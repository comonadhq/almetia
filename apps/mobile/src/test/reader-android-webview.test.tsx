import { afterEach, describe, expect, mock, test } from "bun:test";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { JSDOM } from "jsdom";

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
  requireNativeModule: () => ({}),
}));

import {
  act,
  cleanup,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setMockAsyncMeasureLayoutHandler,
  setMockInnerViewMeasureResolver,
  setMockMeasureLayoutResolver,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./native";

const { DEFAULT_READER_PREFERENCES, GEIST_MOBILE_PALETTES } =
  await import("../components/reader/geist-theme");
const {
  buildReaderWebViewHtml,
  buildReaderWebViewJumpScript,
  buildReaderWebViewUpdateScript,
  encodeBoundedMediaDataUri,
  loadBoundedWebViewMediaDataUris,
  MAX_WEBVIEW_MEDIA_DATA_URI_BYTES,
  parseReaderWebViewMessage,
  resolveWebViewRangeOffsets,
  resolveWebViewTapAction,
  shouldAllowReaderWebViewNavigation,
} = await import("../components/reader/reader-webview-html");
const {
  ReaderSurface,
  resolveFallbackProgressFromScrollY,
  resolveFallbackScrollTargetY,
} = await import("../components/reader/ReaderSurface");

const MEDIA_BLOCK_UUID = "11111111-1111-4111-8111-111111111111";
const MEDIA_INLINE_UUID = "22222222-2222-4222-8222-222222222222";
const MEDIA_RETRY_UUID = "33333333-3333-4333-8333-333333333333";

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0x0f, 0x04, 0x00, 0x09, 0xfb, 0x03, 0xfd,
  0xfb, 0x5e, 0x6b, 0x2b, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

afterEach(() => {
  cleanup();
  resetMobileTestHarness();
});

function toRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry;
  }
  return out;
}

function createJsdomForWebView(html: string): {
  readonly dom: JSDOM;
  readonly messages: Record<string, unknown>[];
} {
  const messages: Record<string, unknown>[] = [];
  const dom = new JSDOM(html, {
    url: "about:blank",
    runScripts: "dangerously",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage(raw: string) {
            const parsed: unknown = JSON.parse(raw);
            const record = toRecord(parsed);
            if (record !== null) {
              messages.push(record);
            }
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value(xOrOpts: number | ScrollToOptions, y?: number) {
          const nextY =
            typeof xOrOpts === "object" && xOrOpts !== null
              ? (xOrOpts.top ?? 0)
              : (y ?? 0);
          Object.defineProperty(win, "scrollY", {
            value: nextY,
            configurable: true,
          });
        },
        configurable: true,
      });
    },
  });
  return { dom, messages };
}

describe("Android sandboxed WebView Reader [criterion:READ-3] [criterion:READ-4] [criterion:READ-5] [criterion:READ-6] [criterion:READ-7]", () => {
  test("[criterion:READ-3] [control:reading-s2-android-csp] generates nonced CSP HTML from ReaderProjection, escapes raw HTML, blocks external navigation, and validates bridge payloads", () => {
    const markdown = [
      "# Unsafe <script>alert(1)</script> Heading",
      "",
      'Body with <img src=x onerror="alert(2)"> and [link](https://evil.example).',
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);

    const builtA = buildReaderWebViewHtml({
      documentKey: "doc-1:snap-1",
      nonce: "nonce-alpha-123",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
    });
    const builtB = buildReaderWebViewHtml({
      documentKey: "doc-1:snap-1",
      nonce: "nonce-beta-456",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
    });

    expect(builtA.nonce).toBe("nonce-alpha-123");
    expect(builtB.nonce).toBe("nonce-beta-456");
    expect(builtA.html).toContain(
      `default-src 'none'; script-src 'nonce-nonce-alpha-123'; style-src 'nonce-nonce-alpha-123'; img-src data:; base-uri 'none'; form-action 'none';`,
    );
    expect(builtA.html).toContain('<style nonce="nonce-alpha-123">');
    expect(builtA.html).toContain('<script nonce="nonce-alpha-123">');
    expect(builtA.html).not.toMatch(/\sstyle="/);

    const dom = new JSDOM(builtA.html);
    expect(dom.window.document.querySelectorAll("script").length).toBe(1);
    expect(dom.window.document.querySelectorAll("img").length).toBe(0);
    expect(dom.window.document.querySelectorAll("a[href]").length).toBe(0);
    expect(dom.window.document.body.textContent).toContain(
      "<script>alert(1)</script>",
    );

    expect(shouldAllowReaderWebViewNavigation("about:blank")).toBe(true);
    expect(shouldAllowReaderWebViewNavigation("about:srcdoc")).toBe(true);
    expect(shouldAllowReaderWebViewNavigation("https://example.com")).toBe(
      false,
    );
    expect(shouldAllowReaderWebViewNavigation("http://example.com")).toBe(
      false,
    );
    expect(shouldAllowReaderWebViewNavigation("file:///etc/passwd")).toBe(
      false,
    );
    expect(shouldAllowReaderWebViewNavigation("javascript:alert(1)")).toBe(
      false,
    );
    expect(shouldAllowReaderWebViewNavigation("intent://scan")).toBe(false);
    expect(
      shouldAllowReaderWebViewNavigation("data:text/html,<script>1</script>"),
    ).toBe(false);

    expect(
      parseReaderWebViewMessage("not-json", {
        expectedDocumentKey: "doc-1:snap-1",
        expectedNonce: "nonce-alpha-123",
        plainText: projection.plainText,
      }),
    ).toBeNull();
    expect(
      parseReaderWebViewMessage(
        JSON.stringify({
          type: "background_tap",
          nonce: "wrong-nonce",
          documentKey: "doc-1:snap-1",
          x: 10,
          y: 20,
        }),
        {
          expectedDocumentKey: "doc-1:snap-1",
          expectedNonce: "nonce-alpha-123",
          plainText: projection.plainText,
        },
      ),
    ).toBeNull();
    expect(
      parseReaderWebViewMessage(
        JSON.stringify({
          type: "selection",
          nonce: "nonce-alpha-123",
          documentKey: "doc-1:snap-1",
          startOffset: 0,
          endOffset: 5,
          exact: "STALE",
        }),
        {
          expectedDocumentKey: "doc-1:snap-1",
          expectedNonce: "nonce-alpha-123",
          plainText: projection.plainText,
        },
      ),
    ).toBeNull();
  });

  test("[criterion:READ-4] [control:reading-s2-android-media] bounds embedded data URIs, rejects SVG/oversized media, and keeps almetia-media slots outside canonical offsets with stable placeholder dimensions", async () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).toStartWith("data:image/png;base64,");
    if (validUri === null) {
      throw new Error("Expected valid PNG data URI");
    }

    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect(encodeBoundedMediaDataUri(svgBytes)).toBeNull();

    const oversized = new Uint8Array(MAX_WEBVIEW_MEDIA_DATA_URI_BYTES + 16);
    oversized.set(VALID_PNG_BYTES, 0);
    expect(encodeBoundedMediaDataUri(oversized)).toBeNull();

    const markdown = [
      "First paragraph before image.",
      "",
      `![System diagram](almetia-media:${MEDIA_BLOCK_UUID})`,
      "",
      "Second paragraph after image.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    const blockSlot = projection.media[0];
    expect(blockSlot).toBeDefined();

    const missingHtml = buildReaderWebViewHtml({
      documentKey: "doc-media",
      nonce: "nonce-media-1",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: blockSlot?.id ?? "slot-1",
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: blockSlot?.anchorOffset ?? 0,
          alt: "System diagram",
          placement: "block",
          localPath: null,
          width: 800,
          height: 400,
          state: "missing",
        },
      ],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 360,
    });

    const cachedHtml = buildReaderWebViewHtml({
      documentKey: "doc-media",
      nonce: "nonce-media-1",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: blockSlot?.id ?? "slot-1",
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: blockSlot?.anchorOffset ?? 0,
          alt: "System diagram",
          placement: "block",
          localPath: "file:///cache/diagram.png",
          width: 800,
          height: 400,
          state: "cached",
        },
      ],
      mediaDataUris: new Map([[MEDIA_BLOCK_UUID, validUri ?? ""]]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 360,
    });

    const missingDom = new JSDOM(missingHtml.html);
    const cachedDom = new JSDOM(cachedHtml.html);
    const missingFigure = missingDom.window.document.querySelector(
      `figure[data-reader-media-slot="true"][data-media-id="${MEDIA_BLOCK_UUID}"]`,
    );
    const cachedFigure = cachedDom.window.document.querySelector(
      `figure[data-reader-media-slot="true"][data-media-id="${MEDIA_BLOCK_UUID}"]`,
    );
    expect(missingFigure?.getAttribute("data-reader-non-text")).toBe("true");
    expect(cachedFigure?.getAttribute("data-reader-non-text")).toBe("true");
    expect(missingFigure?.getAttribute("data-placeholder-height")).toBe(
      cachedFigure?.getAttribute("data-placeholder-height"),
    );
    expect(
      missingFigure?.querySelector(
        `[data-retry-media-id="${MEDIA_BLOCK_UUID}"]`,
      ),
    ).not.toBeNull();
    const img = cachedFigure?.querySelector("img");
    expect(img?.getAttribute("src")).toStartWith("data:image/png;base64,");
    expect(cachedHtml.html).not.toContain("file:///cache/diagram.png");

    const bounded = await loadBoundedWebViewMediaDataUris(
      [
        {
          id: "s-a",
          mediaId: "m-a",
          anchorOffset: 0,
          alt: "A",
          placement: "block",
          localPath: "file:///a.png",
          width: 100,
          height: 100,
          state: "cached",
        },
        {
          id: "s-b",
          mediaId: "m-b",
          anchorOffset: 10,
          alt: "B",
          placement: "block",
          localPath: "file:///b.png",
          width: 100,
          height: 100,
          state: "cached",
        },
      ],
      async () => validUri,
      Math.ceil((validUri.length * 3) / 4),
    );
    expect(bounded.size).toBe(1);
    expect(bounded.has("m-a")).toBe(true);
    expect(bounded.has("m-b")).toBe(false);
  });

  test("[criterion:READ-5] [control:reading-s2-utf16] preserves exact UTF-16 offsets across emoji, ZWJ families, inline and block media, Highlights, Find matches, and TOC headings", () => {
    const markdown = [
      "## Section 🚀 Launch",
      "",
      `Alpha 👨‍👩‍👧‍👦 inline ![badge](almetia-media:${MEDIA_INLINE_UUID}) omega café.`,
      "",
      `![Architecture](almetia-media:${MEDIA_BLOCK_UUID})`,
      "",
      "Final target word appears here.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    const omegaStart = projection.plainText.indexOf("omega");
    const omegaEnd = omegaStart + "omega café".length;
    const targetStart = projection.plainText.indexOf("target");
    const targetEnd = targetStart + "target".length;
    const inlineSlot = projection.media.find(
      (slot) => slot.mediaId === MEDIA_INLINE_UUID,
    );
    const blockSlot = projection.media.find(
      (slot) => slot.mediaId === MEDIA_BLOCK_UUID,
    );
    expect(inlineSlot).toBeDefined();
    expect(blockSlot).toBeDefined();

    const built = buildReaderWebViewHtml({
      documentKey: "doc-utf16",
      nonce: "nonce-utf16",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        ...(inlineSlot !== undefined
          ? [
              {
                id: inlineSlot.id,
                mediaId: inlineSlot.mediaId,
                anchorOffset: inlineSlot.anchorOffset,
                alt: inlineSlot.alt,
                placement: inlineSlot.placement,
                localPath: null,
                width: 64,
                height: 64,
                state: "missing" as const,
              },
            ]
          : []),
        ...(blockSlot !== undefined
          ? [
              {
                id: blockSlot.id,
                mediaId: blockSlot.mediaId,
                anchorOffset: blockSlot.anchorOffset,
                alt: blockSlot.alt,
                placement: blockSlot.placement,
                localPath: null,
                width: 640,
                height: 360,
                state: "missing" as const,
              },
            ]
          : []),
      ],
      mediaDataUris: new Map(),
      highlights: [
        {
          id: "hl-1",
          startOffset: omegaStart,
          endOffset: omegaEnd,
          color: "amber",
        },
      ],
      matches: [
        {
          startOffset: targetStart,
          endOffset: targetEnd,
          active: true,
        },
      ],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
    });

    const dom = new JSDOM(built.html);
    const proseRoot = dom.window.document.getElementById("reader-prose");
    expect(proseRoot).not.toBeNull();

    const headingEl = proseRoot?.querySelector(
      '[data-reader-block-kind="heading"]',
    );
    expect(headingEl?.textContent).toContain("Section 🚀 Launch");

    const hlMark = proseRoot?.querySelector('mark[data-highlight-id="hl-1"]');
    expect(hlMark?.textContent).toBe("omega café");
    const rangeHl = dom.window.document.createRange();
    if (hlMark !== null && hlMark !== undefined && proseRoot !== null) {
      rangeHl.selectNodeContents(hlMark);
      const resolved = resolveWebViewRangeOffsets(
        proseRoot,
        rangeHl,
        projection.blocks,
      );
      expect(resolved).toEqual({
        startOffset: omegaStart,
        endOffset: omegaEnd,
        exact: "omega café",
      });
      expect(
        projection.plainText.slice(resolved?.startOffset, resolved?.endOffset),
      ).toBe("omega café");
    }

    const matchMark = proseRoot?.querySelector(
      'mark[data-find-match-index="0"][data-active="true"]',
    );
    expect(matchMark?.textContent).toBe("target");
    if (matchMark !== null && matchMark !== undefined && proseRoot !== null) {
      const rangeMatch = dom.window.document.createRange();
      rangeMatch.selectNodeContents(matchMark);
      const resolvedMatch = resolveWebViewRangeOffsets(
        proseRoot,
        rangeMatch,
        projection.blocks,
      );
      expect(resolvedMatch).toEqual({
        startOffset: targetStart,
        endOffset: targetEnd,
        exact: "target",
      });
    }

    if (proseRoot !== null) {
      const blockEls = proseRoot.querySelectorAll("[data-reader-block-id]");
      const p1 = blockEls[1];
      const p2 = blockEls[2];
      if (p1 !== undefined && p2 !== undefined) {
        const acrossMedia = dom.window.document.createRange();
        acrossMedia.setStart(p1, 0);
        acrossMedia.setEnd(p2, p2.childNodes.length);
        const resolvedAcross = resolveWebViewRangeOffsets(
          proseRoot,
          acrossMedia,
          projection.blocks,
        );
        expect(resolvedAcross).not.toBeNull();
        if (resolvedAcross !== null) {
          expect(
            projection.plainText.slice(
              resolvedAcross.startOffset,
              resolvedAcross.endOffset,
            ),
          ).toBe(resolvedAcross.exact);
          expect(resolvedAcross.exact).not.toContain("Tap to retry");
        }
      }
    }
  });

  test("[criterion:READ-6] [criterion:READ-7] [control:reading-s2-gestures] [control:reading-s2-android-reflow] enforces 1 action per gesture and locks visible passage across reflow with zero progress writes", () => {
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: true,
        hadSelectionAtPointerDown: false,
        isScrolling: false,
        retryMediaId: "m1",
        highlightTarget: { id: "hl-1", startOffset: 0, endOffset: 5 },
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: false,
        hadSelectionAtPointerDown: true,
        isScrolling: false,
        retryMediaId: null,
        highlightTarget: null,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: false,
        hadSelectionAtPointerDown: false,
        isScrolling: true,
        retryMediaId: null,
        highlightTarget: null,
      }),
    ).toEqual({ kind: "none" });
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: false,
        hadSelectionAtPointerDown: false,
        isScrolling: false,
        retryMediaId: "m1",
        highlightTarget: { id: "hl-1", startOffset: 0, endOffset: 5 },
      }),
    ).toEqual({ kind: "retry_media", mediaId: "m1" });
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: false,
        hadSelectionAtPointerDown: false,
        isScrolling: false,
        retryMediaId: null,
        highlightTarget: { id: "hl-1", startOffset: 0, endOffset: 5 },
      }),
    ).toEqual({
      kind: "highlight_tap",
      highlightId: "hl-1",
      startOffset: 0,
      endOffset: 5,
    });
    expect(
      resolveWebViewTapAction({
        hasActiveSelection: false,
        hadSelectionAtPointerDown: false,
        isScrolling: false,
        retryMediaId: null,
        highlightTarget: null,
      }),
    ).toEqual({ kind: "background_tap" });

    const markdown = [
      "First paragraph with highlight target here.",
      "",
      `![Chart](almetia-media:${MEDIA_RETRY_UUID})`,
      "",
      "Second paragraph after the chart.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    const hlStart = projection.plainText.indexOf("highlight target");
    const hlEnd = hlStart + "highlight target".length;
    const slot = projection.media[0];
    expect(slot).toBeDefined();

    const built = buildReaderWebViewHtml({
      documentKey: "doc-gesture",
      nonce: "nonce-gesture",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: slot?.id ?? "s1",
          mediaId: MEDIA_RETRY_UUID,
          anchorOffset: slot?.anchorOffset ?? 0,
          alt: "Chart",
          placement: "block",
          localPath: null,
          width: 400,
          height: 220,
          state: "missing",
        },
      ],
      mediaDataUris: new Map(),
      highlights: [
        {
          id: "hl-g1",
          startOffset: hlStart,
          endOffset: hlEnd,
          color: "amber",
        },
      ],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
    });

    const { dom, messages } = createJsdomForWebView(built.html);
    const doc = dom.window.document;
    expect(messages.some((msg) => msg.type === "ready")).toBe(true);
    messages.length = 0;

    const retryBtn = doc.querySelector<HTMLElement>(
      `[data-retry-media-id="${MEDIA_RETRY_UUID}"]`,
    );
    expect(retryBtn).not.toBeNull();
    retryBtn?.click();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.type).toBe("retry_media");
    expect(messages[0]?.mediaId).toBe(MEDIA_RETRY_UUID);

    messages.length = 0;
    const hlMark = doc.querySelector<HTMLElement>(
      'mark[data-highlight-id="hl-g1"]',
    );
    expect(hlMark).not.toBeNull();
    hlMark?.click();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.type).toBe("highlight_tap");
    expect(messages[0]?.highlightId).toBe("hl-g1");

    messages.length = 0;
    const secondBlock = doc.querySelectorAll<HTMLElement>(
      "[data-reader-block-id]",
    )[1];
    secondBlock?.click();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.type).toBe("background_tap");

    messages.length = 0;
    const readerApi = Reflect.get(dom.window, "__almetiaReader");
    const applyUpdate =
      typeof readerApi === "object" && readerApi !== null
        ? Reflect.get(readerApi, "applyUpdate")
        : undefined;
    expect(typeof applyUpdate).toBe("function");
    if (typeof applyUpdate === "function") {
      applyUpdate({
        fontSize: 22,
        lineHeightMultiple: 1.8,
        fontFamily: "sans",
        horizontalMargin: 32,
        textColor: "#111111",
        mutedColor: "#666666",
        backgroundColor: "#ffffff",
      });
    }
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    const progressWrites = messages.filter(
      (msg) => msg.type === "scroll_progress",
    );
    expect(progressWrites).toHaveLength(0);
    expect(messages.some((msg) => msg.type === "reflow_done")).toBe(true);
  });

  test("[criterion:READ-3] [criterion:READ-5] [criterion:READ-6] [criterion:READ-7] mounts sandboxed ReaderSurface on Android, injects updates without reloading HTML, and routes validated events", async () => {
    setTestPlatformOs("android");
    const markdown =
      "Hello 🚀 Android WebView world.\n\nSecond paragraph for Highlight.";
    const projection = projectMarkdownToReaderText(markdown);
    const hlStart = projection.plainText.indexOf("Android WebView");
    const hlEnd = hlStart + "Android WebView".length;

    const selections: {
      startOffset: number;
      endOffset: number;
      exact: string;
    }[] = [];
    const progressEvents: number[] = [];
    const highlightTaps: string[] = [];
    let backgroundTaps = 0;
    const retried: string[] = [];

    const { rerender } = render(
      <ReaderSurface
        documentKey="doc-android-1:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={[]}
        highlights={[
          {
            id: "hl-a1",
            startOffset: hlStart,
            endOffset: hlEnd,
            color: "amber",
          },
        ]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.25}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={(sel) => {
          selections.push(sel);
        }}
        onHighlightAction={() => {}}
        onScrollProgress={(p) => {
          progressEvents.push(p);
        }}
        onHighlightTap={(tap) => {
          highlightTaps.push(tap.highlightId);
        }}
        onBackgroundTap={() => {
          backgroundTaps += 1;
        }}
        onRetryMedia={(mediaId) => {
          retried.push(mediaId);
        }}
        readMediaAsDataUri={async () => null}
      />,
    );

    expect(screen.getByTestId("android-reader-webview")).toBeDefined();
    const wv = getActiveMockWebView();
    expect(wv).not.toBeNull();
    expect(wv?.props.allowFileAccess).toBe(false);
    expect(wv?.props.allowUniversalAccessFromFileURLs).toBe(false);
    expect(wv?.props.domStorageEnabled).toBe(false);
    expect(wv?.props.mixedContentMode).toBe("never");
    expect(wv?.props.originWhitelist).toEqual(["*"]);
    expect(wv?.checkNavigation("about:blank")).toBe(true);
    expect(wv?.checkNavigation("about:srcdoc")).toBe(true);
    expect(wv?.checkNavigation("https://attacker.example")).toBe(false);
    expect(wv?.checkNavigation("intent://scan/#Intent;end")).toBe(false);
    expect(wv?.checkNavigation("file:///etc/passwd")).toBe(false);

    const initialSource = toRecord(wv?.props.source);
    const initialHtml =
      typeof initialSource?.html === "string" ? initialSource.html : undefined;
    expect(typeof initialHtml).toBe("string");
    const nonceMatch = initialHtml?.match(/script-src 'nonce-([^']+)'/);
    const nonce = nonceMatch?.[1] ?? "";
    expect(nonce.length).toBeGreaterThanOrEqual(16);

    act(() => {
      wv?.sendMessage(
        JSON.stringify({
          type: "selection",
          nonce,
          documentKey: "doc-android-1:snap-1",
          startOffset: hlStart,
          endOffset: hlEnd,
          exact: "Android WebView",
        }),
      );
      wv?.sendMessage(
        JSON.stringify({
          type: "selection",
          nonce,
          documentKey: "doc-android-1:snap-1",
          startOffset: hlStart,
          endOffset: hlEnd,
          exact: "STALE TEXT",
        }),
      );
      wv?.sendMessage(
        JSON.stringify({
          type: "highlight_tap",
          nonce,
          documentKey: "doc-android-1:snap-1",
          highlightId: "hl-a1",
          startOffset: hlStart,
          endOffset: hlEnd,
        }),
      );
      wv?.sendMessage(
        JSON.stringify({
          type: "background_tap",
          nonce,
          documentKey: "doc-android-1:snap-1",
          x: 100,
          y: 200,
        }),
      );
      wv?.sendMessage(
        JSON.stringify({
          type: "retry_media",
          nonce,
          documentKey: "doc-android-1:snap-1",
          mediaId: "m-retry-9",
        }),
      );
      wv?.sendMessage(
        JSON.stringify({
          type: "scroll_progress",
          nonce,
          documentKey: "doc-android-1:snap-1",
          progress: 0.42,
          direction: "forward",
          scrollable: true,
        }),
      );
    });

    expect(selections).toEqual([
      {
        startOffset: hlStart,
        endOffset: hlEnd,
        exact: "Android WebView",
      },
    ]);
    expect(highlightTaps).toEqual(["hl-a1"]);
    expect(backgroundTaps).toBe(1);
    expect(retried).toEqual(["m-retry-9"]);
    expect(progressEvents).toEqual([0.42]);

    rerender(
      <ReaderSurface
        documentKey="doc-android-1:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={[]}
        highlights={[
          {
            id: "hl-a1",
            startOffset: hlStart,
            endOffset: hlEnd,
            color: "amber",
          },
        ]}
        matches={[]}
        scrollRequest={{ offset: hlStart, requestId: 1 }}
        initialProgress={0.25}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 21,
          horizontalMargin: "wide",
        }}
        palette={GEIST_MOBILE_PALETTES.sepia}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        readMediaAsDataUri={async () => null}
      />,
    );

    await waitFor(() => {
      const updatedWv = getActiveMockWebView();
      const afterSource = toRecord(updatedWv?.props.source);
      const afterHtml =
        typeof afterSource?.html === "string" ? afterSource.html : undefined;
      expect(afterHtml).toBe(initialHtml);
      expect(
        updatedWv?.injectedScripts.some((s) => s.includes("applyUpdate")),
      ).toBe(true);
      expect(updatedWv?.injectedScripts.some((s) => s.includes("jumpTo"))).toBe(
        true,
      );
    });
  });

  test("reports rendered scroll fraction via jump_settled after programmatic jumps without triggering passive scroll_progress", async () => {
    setTestPlatformOs("android");
    const markdown = [
      "# Intro",
      "",
      "Short intro paragraph before a tall hero graphic.",
      "",
      "## Deep Section",
      "",
      "Target prose positioned lower visually than its character fraction.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    const headingStart = projection.plainText.indexOf("Deep Section");

    const built = buildReaderWebViewHtml({
      documentKey: "doc-jump-settled",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0.1,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 360,
      maxContentWidth: 680,
    });

    const parsedValid = parseReaderWebViewMessage(
      JSON.stringify({
        type: "jump_settled",
        nonce: built.nonce,
        documentKey: "doc-jump-settled",
        requestId: 3,
        progress: 0.77,
        scrollable: true,
      }),
      {
        expectedDocumentKey: "doc-jump-settled",
        expectedNonce: built.nonce,
        plainText: projection.plainText,
      },
    );
    expect(parsedValid).toEqual({
      type: "jump_settled",
      nonce: built.nonce,
      documentKey: "doc-jump-settled",
      requestId: 3,
      progress: 0.77,
      scrollable: true,
    });

    const parsedInvalid = parseReaderWebViewMessage(
      JSON.stringify({
        type: "jump_settled",
        nonce: built.nonce,
        documentKey: "doc-jump-settled",
        requestId: 0,
        progress: 1.5,
        scrollable: true,
      }),
      {
        expectedDocumentKey: "doc-jump-settled",
        expectedNonce: built.nonce,
        plainText: projection.plainText,
      },
    );
    expect(parsedInvalid).toBeNull();

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
    });
    const posted: string[] = [];
    Object.defineProperty(dom.window, "ReactNativeWebView", {
      value: {
        postMessage(payload: string) {
          posted.push(payload);
        },
      },
      configurable: true,
    });
    let currentScrollY = 0;
    Object.defineProperty(dom.window, "scrollY", {
      get: () => currentScrollY,
      configurable: true,
    });
    Object.defineProperty(dom.window, "innerHeight", {
      value: 600,
      configurable: true,
    });
    Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
      value: 1600,
      configurable: true,
    });
    Object.defineProperty(dom.window, "scrollTo", {
      value(options?: ScrollToOptions | number, y?: number) {
        if (typeof options === "object" && options !== null) {
          currentScrollY = Math.max(0, Math.min(1000, options.top ?? 0));
        } else if (typeof y === "number") {
          currentScrollY = Math.max(0, Math.min(1000, y));
        }
      },
      configurable: true,
    });

    const deepBlock = Array.from(
      dom.window.document.querySelectorAll("[data-reader-block-id]"),
    ).find((el) => {
      const start = Number.parseInt(
        el.getAttribute("data-reader-block-start") ?? "-1",
        10,
      );
      return start === headingStart;
    });
    expect(deepBlock).toBeDefined();
    if (deepBlock !== undefined) {
      Object.defineProperty(deepBlock, "getBoundingClientRect", {
        value: () => ({
          top: 782 - currentScrollY,
          bottom: 830 - currentScrollY,
          left: 0,
          right: 360,
          width: 360,
          height: 48,
          x: 0,
          y: 782 - currentScrollY,
          toJSON: () => ({}),
        }),
        configurable: true,
      });
    }

    const rawReaderApi: unknown = Reflect.get(dom.window, "__almetiaReader");
    const readerApi = toRecord(rawReaderApi);
    const jumpToFn = readerApi?.jumpTo;
    expect(typeof jumpToFn).toBe("function");
    posted.length = 0;
    if (typeof jumpToFn === "function") {
      jumpToFn({ offset: headingStart, requestId: 4 });
    }

    const decoded = posted
      .map((raw) =>
        parseReaderWebViewMessage(raw, {
          expectedDocumentKey: "doc-jump-settled",
          expectedNonce: built.nonce,
          plainText: projection.plainText,
        }),
      )
      .filter((msg) => msg !== null);
    const expectedHeadingProgress =
      Math.round((headingStart / projection.plainText.length) * 1_000_000) /
      1_000_000;
    expect(decoded.some((msg) => msg.type === "scroll_progress")).toBe(false);
    expect(decoded).toContainEqual({
      type: "jump_settled",
      nonce: built.nonce,
      documentKey: "doc-jump-settled",
      requestId: 4,
      progress: expectedHeadingProgress,
      scrollable: true,
    });
    currentScrollY = 0;
    if (typeof jumpToFn === "function") {
      jumpToFn({ progress: expectedHeadingProgress, offset: 0, requestId: 5 });
    }
    expect(currentScrollY).toBe(770);
    dom.window.close();

    const settledPayloads: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    render(
      <ReaderSurface
        documentKey="doc-jump-settled"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={[]}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: headingStart, requestId: 4 }}
        initialProgress={0.1}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => settledPayloads.push(payload)}
        readMediaAsDataUri={async () => null}
      />,
    );
    const wv = getActiveMockWebView();
    const src = toRecord(wv?.props.source);
    const html = typeof src?.html === "string" ? src.html : "";
    const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
    act(() => {
      wv?.sendMessage(
        JSON.stringify({
          type: "jump_settled",
          nonce,
          documentKey: "doc-jump-settled",
          requestId: 4,
          progress: 0.77,
          scrollable: true,
        }),
      );
    });
    expect(settledPayloads).toEqual([
      { requestId: 4, progress: 0.77, scrollable: true },
    ]);
  });

  test("[criterion:READ-5] scrolls tall fenced code blocks to the exact DOM Range line rect instead of character-ratio estimation", () => {
    const fenceLines = Array.from({ length: 90 }, () => "x").join("\n");
    const needleLine = `needle ${"a".repeat(1700)}`;
    const trailing = Array.from(
      { length: 50 },
      (_, i) => `Short trailing paragraph ${String(i)}.`,
    ).join("\n\n");
    const markdown = `\`\`\`\n${fenceLines}\n${needleLine}\n\`\`\`\n\n${trailing}`;
    const projection = projectMarkdownToReaderText(markdown);
    const needleOffset = projection.plainText.indexOf("needle");
    expect(needleOffset).toBeGreaterThan(100);

    const built = buildReaderWebViewHtml({
      documentKey: "doc-tall-fence",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [
        {
          startOffset: needleOffset,
          endOffset: needleOffset + "needle".length,
          active: true,
        },
      ],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 335,
      maxContentWidth: 680,
    });

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
    });
    const posted: string[] = [];
    Object.defineProperty(dom.window, "ReactNativeWebView", {
      value: {
        postMessage(payload: string) {
          posted.push(payload);
        },
      },
      configurable: true,
    });
    let currentScrollY = 0;
    Object.defineProperty(dom.window, "scrollY", {
      get: () => currentScrollY,
      configurable: true,
    });
    Object.defineProperty(dom.window, "innerHeight", {
      value: 667,
      configurable: true,
    });
    Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
      value: 5200,
      configurable: true,
    });
    Object.defineProperty(dom.window, "scrollTo", {
      value(options?: ScrollToOptions | number, y?: number) {
        if (typeof options === "object" && options !== null) {
          currentScrollY = Math.max(0, Math.min(4533, options.top ?? 0));
        } else if (typeof y === "number") {
          currentScrollY = Math.max(0, Math.min(4533, y));
        }
      },
      configurable: true,
    });

    const codeBlockEl = dom.window.document.querySelector(
      '[data-reader-block-kind="code"]',
    );
    expect(codeBlockEl).not.toBeNull();
    if (codeBlockEl !== null) {
      Object.defineProperty(codeBlockEl, "getBoundingClientRect", {
        value: () => ({
          top: 20 - currentScrollY,
          bottom: 2420 - currentScrollY,
          left: 0,
          right: 335,
          width: 335,
          height: 2400,
          x: 0,
          y: 20 - currentScrollY,
          toJSON: () => ({}),
        }),
        configurable: true,
      });
    }

    const lineHeightPx = 22;
    const computeRangeTop = (range: Range): number => {
      if (codeBlockEl === null || !codeBlockEl.contains(range.startContainer)) {
        return 20 - currentScrollY;
      }
      const prefixRange = dom.window.document.createRange();
      prefixRange.setStart(codeBlockEl, 0);
      prefixRange.setEnd(range.startContainer, range.startOffset);
      const beforeText = prefixRange.toString();
      const lineIndex = beforeText.split("\n").length - 1;
      return 20 + lineIndex * lineHeightPx - currentScrollY;
    };

    const origCreateRange = dom.window.document.createRange.bind(
      dom.window.document,
    );
    Object.defineProperty(dom.window.document, "createRange", {
      value: () => {
        const r = origCreateRange();
        const makeRect = () => {
          const top = computeRangeTop(r);
          return {
            top,
            bottom: top + lineHeightPx,
            left: 0,
            right: 335,
            width: 335,
            height: lineHeightPx,
            x: 0,
            y: top,
            toJSON: () => ({}),
          };
        };
        Object.defineProperty(r, "getBoundingClientRect", {
          value: makeRect,
          configurable: true,
        });
        Object.defineProperty(r, "getClientRects", {
          value: () => [makeRect()],
          configurable: true,
        });
        return r;
      },
      configurable: true,
    });

    const rawReaderApi: unknown = Reflect.get(dom.window, "__almetiaReader");
    const readerApi = toRecord(rawReaderApi);
    const jumpToFn = readerApi?.jumpTo;
    expect(typeof jumpToFn).toBe("function");
    if (typeof jumpToFn === "function") {
      jumpToFn({ offset: needleOffset, requestId: 1 });
    }

    const expectedNeedleDocTop = 20 + 90 * lineHeightPx;
    const visibleNeedleTop = expectedNeedleDocTop - currentScrollY;
    expect(visibleNeedleTop).toBeGreaterThanOrEqual(0);
    expect(visibleNeedleTop).toBeLessThanOrEqual(60);
    dom.window.close();
  });

  test("[criterion:READ-7] preserves passage within 2 paragraphs when restoring progress from phone (375x667) to tablet (1024x1366) on heterogeneous paragraph lengths (D12)", () => {
    const shortParagraphs = Array.from(
      { length: 150 },
      () => "A short field note.",
    );
    const longBody =
      "Reading at a different screen width changes how many lines a paragraph occupies. "
        .repeat(8)
        .trim();
    const longParagraphs = Array.from({ length: 28 }, () => longBody);
    const markdown = [...shortParagraphs, ...longParagraphs].join("\n\n");
    const projection = projectMarkdownToReaderText(markdown);

    function mountSimulatedViewport(spec: {
      readonly width: number;
      readonly height: number;
      readonly initialProgress: number;
    }) {
      const usableWidth = Math.min(680, spec.width) - 40;
      const charsPerLine = Math.max(12, Math.floor(usableWidth / (17 * 0.54)));
      const lineHeight = 17 * 1.65;
      const paragraphGap = 15.3;
      const blockRects: {
        readonly top: number;
        readonly height: number;
        readonly index: number;
      }[] = [];
      let y = 16;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        const lines = Math.max(
          1,
          Math.ceil((block?.text.length ?? 0) / charsPerLine),
        );
        const height = lines * lineHeight;
        blockRects.push({ top: y, height, index: i });
        y += height + paragraphGap;
      }
      const totalHeight = y + 32;
      const maxScroll = Math.max(0, totalHeight - spec.height);

      const built = buildReaderWebViewHtml({
        documentKey: "doc-d12",
        plainText: projection.plainText,
        blocks: projection.blocks,
        mediaSlots: projection.media,
        media: [],
        mediaDataUris: new Map(),
        highlights: [],
        matches: [],
        initialProgress: spec.initialProgress,
        preferences: DEFAULT_READER_PREFERENCES,
        palette: GEIST_MOBILE_PALETTES.light,
        containerWidth: usableWidth,
        maxContentWidth: 680,
      });

      const dom = new JSDOM(built.html, {
        runScripts: "outside-only",
        url: "about:blank",
      });
      const posted: string[] = [];
      Object.defineProperty(dom.window, "ReactNativeWebView", {
        value: {
          postMessage(payload: string) {
            posted.push(payload);
          },
        },
        configurable: true,
      });
      let currentScrollY = 0;
      Object.defineProperty(dom.window, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(dom.window, "innerHeight", {
        value: spec.height,
        configurable: true,
      });
      Object.defineProperty(
        dom.window.document.documentElement,
        "scrollHeight",
        {
          value: totalHeight,
          configurable: true,
        },
      );
      Object.defineProperty(dom.window, "scrollTo", {
        value(options?: ScrollToOptions | number, top?: number) {
          if (typeof options === "object" && options !== null) {
            currentScrollY = Math.max(0, Math.min(maxScroll, options.top ?? 0));
          } else if (typeof top === "number") {
            currentScrollY = Math.max(0, Math.min(maxScroll, top));
          }
        },
        configurable: true,
      });

      const blockEls = Array.from(
        dom.window.document.querySelectorAll("[data-reader-block-id]"),
      );
      for (let i = 0; i < blockEls.length; i += 1) {
        const el = blockEls[i];
        const box = blockRects[i];
        if (el !== undefined && box !== undefined) {
          Object.defineProperty(el, "getBoundingClientRect", {
            value: () => ({
              top: box.top - currentScrollY,
              bottom: box.top + box.height - currentScrollY,
              left: 0,
              right: usableWidth,
              width: usableWidth,
              height: box.height,
              x: 0,
              y: box.top - currentScrollY,
              toJSON: () => ({}),
            }),
            configurable: true,
          });
        }
      }

      const scriptEl = dom.window.document.querySelector("script[nonce]");
      if (scriptEl?.textContent) {
        dom.window.eval(scriptEl.textContent);
      }

      return {
        dom,
        built,
        blockRects,
        posted,
        getScrollY: () => currentScrollY,
        setScrollY: (nextY: number) => {
          currentScrollY = Math.max(0, Math.min(maxScroll, nextY));
        },
      };
    }

    const phone = mountSimulatedViewport({
      width: 375,
      height: 667,
      initialProgress: 0,
    });
    const block150Phone = phone.blockRects[150];
    expect(block150Phone).toBeDefined();
    phone.posted.length = 0;
    phone.setScrollY((block150Phone?.top ?? 0) - 12);
    phone.dom.window.dispatchEvent(new phone.dom.window.Event("scroll"));
    const progressMsg = phone.posted
      .map((raw) =>
        parseReaderWebViewMessage(raw, {
          expectedDocumentKey: "doc-d12",
          expectedNonce: phone.built.nonce,
          plainText: projection.plainText,
        }),
      )
      .find((msg) => msg !== null && msg.type === "scroll_progress");
    expect(progressMsg?.type).toBe("scroll_progress");
    const savedProgress =
      progressMsg?.type === "scroll_progress" ? progressMsg.progress : 0;
    phone.dom.window.close();

    const tablet = mountSimulatedViewport({
      width: 1024,
      height: 1366,
      initialProgress: savedProgress,
    });
    const restoredScrollY = tablet.getScrollY();
    const restoredIndex = tablet.blockRects.findIndex(
      (box) => box.top + box.height > restoredScrollY + 12,
    );
    const block150Tablet = tablet.blockRects[150];
    expect(Math.abs(restoredIndex - 150)).toBeLessThanOrEqual(2);
    expect(block150Tablet?.top ?? 0).toBeGreaterThanOrEqual(
      restoredScrollY - 40,
    );
    expect(block150Tablet?.top ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      restoredScrollY + 1366,
    );
    tablet.dom.window.close();
  });

  test("[criterion:READ-6] [criterion:READ-7] preserves DOM selection on typography reflow and emits cleared selection state when prose HTML changes", () => {
    const markdown = "Alpha beta gamma delta epsilon.";
    const projection = projectMarkdownToReaderText(markdown);
    const built = buildReaderWebViewHtml({
      documentKey: "doc-reflow-sel",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 335,
      maxContentWidth: 680,
    });

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
    });
    const posted: string[] = [];
    Object.defineProperty(dom.window, "ReactNativeWebView", {
      value: {
        postMessage(payload: string) {
          posted.push(payload);
        },
      },
      configurable: true,
    });

    Object.defineProperty(dom.window, "scrollTo", {
      value() {},
      configurable: true,
    });
    const blockEl = dom.window.document.querySelector("[data-reader-block-id]");
    const textNode = blockEl?.firstChild ?? null;
    expect(textNode).not.toBeNull();
    if (textNode !== null) {
      const range = dom.window.document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 5);
      const sel = dom.window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    expect(dom.window.getSelection()?.toString()).toBe("Alpha");

    const sameProseHtml =
      dom.window.document.getElementById("reader-prose")?.innerHTML ?? "";
    const rawReaderApi: unknown = Reflect.get(dom.window, "__almetiaReader");
    const readerApi = toRecord(rawReaderApi);
    const applyUpdateFn = readerApi?.applyUpdate;
    expect(typeof applyUpdateFn).toBe("function");

    posted.length = 0;
    if (typeof applyUpdateFn === "function") {
      applyUpdateFn({
        fontSize: 22,
        proseHtml: sameProseHtml,
      });
    }
    expect(
      dom.window.document.querySelector("[data-reader-block-id]")?.firstChild,
    ).toBe(textNode);
    expect(dom.window.getSelection()?.toString()).toBe("Alpha");

    posted.length = 0;
    if (typeof applyUpdateFn === "function") {
      applyUpdateFn({
        fontSize: 22,
        proseHtml: sameProseHtml.replace(
          "Alpha",
          '<mark class="reader-highlight reader-hl-amber" data-highlight-id="hl-1" data-highlight-start="0" data-highlight-end="5">Alpha</mark>',
        ),
      });
    }
    const decodedAfterHtmlSwap = posted
      .map((raw) =>
        parseReaderWebViewMessage(raw, {
          expectedDocumentKey: "doc-reflow-sel",
          expectedNonce: built.nonce,
          plainText: projection.plainText,
        }),
      )
      .filter((msg) => msg !== null);
    expect(decodedAfterHtmlSwap).toContainEqual({
      type: "selection",
      nonce: built.nonce,
      documentKey: "doc-reflow-sel",
      startOffset: 0,
      endOffset: 0,
      exact: "",
    });
    dom.window.close();
  });

  test("[criterion:READ-4] rejects truncated 12-byte PNG headers and swaps undecodable cached images to a retry control", () => {
    const truncatedPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(encodeBoundedMediaDataUri(truncatedPng)).toBeNull();

    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const markdown = `Intro.\n\n![Damaged Chart](almetia-media:${MEDIA_BLOCK_UUID})\n\nOutro.`;
    const projection = projectMarkdownToReaderText(markdown);
    const slot = projection.media[0];
    expect(slot).toBeDefined();
    if (slot === undefined) return;

    const built = buildReaderWebViewHtml({
      documentKey: "doc-damaged-img",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: slot.id,
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: slot.anchorOffset,
          alt: slot.alt,
          placement: slot.placement,
          localPath: "file:///cache/damaged.png",
          width: 400,
          height: 200,
          state: "cached",
        },
      ],
      mediaDataUris: new Map([[MEDIA_BLOCK_UUID, validUri]]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
    });
    const posted: string[] = [];
    Object.defineProperty(dom.window, "ReactNativeWebView", {
      value: {
        postMessage(payload: string) {
          posted.push(payload);
        },
      },
      configurable: true,
    });

    const imgEl = dom.window.document.querySelector(
      "[data-reader-media-slot] img",
    );
    expect(imgEl).not.toBeNull();
    imgEl?.dispatchEvent(new dom.window.Event("error"));

    const retryBtn = dom.window.document.querySelector(
      `[data-retry-media-id="${MEDIA_BLOCK_UUID}"]`,
    );
    expect(retryBtn).not.toBeNull();

    posted.length = 0;
    retryBtn?.dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true }),
    );
    const decoded = posted
      .map((raw) =>
        parseReaderWebViewMessage(raw, {
          expectedDocumentKey: "doc-damaged-img",
          expectedNonce: built.nonce,
          plainText: projection.plainText,
        }),
      )
      .filter((msg) => msg !== null);
    expect(decoded).toContainEqual({
      type: "retry_media",
      nonce: built.nonce,
      documentKey: "doc-damaged-img",
      mediaId: MEDIA_BLOCK_UUID,
    });
    expect(decoded.some((msg) => msg.type === "background_tap")).toBe(false);
    dom.window.close();
  });

  test("[criterion:READ-4] enforces media memory budget incrementally with bounded concurrency and stops scheduling reads on cleanup", async () => {
    setTestPlatformOs("android");
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const twentySlots = Array.from({ length: 20 }, (_, i) => ({
      id: `slot-${String(i)}`,
      mediaId: `media-${String(i)}`,
      anchorOffset: i * 10,
      alt: `Image ${String(i)}`,
      placement: "block" as const,
      localPath: `file:///cache/img-${String(i)}.png`,
      width: 200,
      height: 120,
      state: "cached" as const,
    }));

    let tinyBudgetStarts = 0;
    const tinyResult = await loadBoundedWebViewMediaDataUris(
      twentySlots,
      async () => {
        tinyBudgetStarts += 1;
        return validUri;
      },
      16,
    );
    expect(tinyResult.size).toBe(0);
    expect(tinyBudgetStarts).toBe(0);

    const pendingResolvers: ((val: string | null) => void)[] = [];
    const oneImagePromise = loadBoundedWebViewMediaDataUris(
      twentySlots,
      () =>
        new Promise<string | null>((resolve) => {
          pendingResolvers.push(resolve);
        }),
      Math.ceil((validUri.length * 3) / 4),
    );
    await Promise.resolve();
    expect(pendingResolvers.length).toBeLessThanOrEqual(2);
    expect(pendingResolvers.length).toBe(1);
    pendingResolvers[0]?.(validUri);
    const oneImageMap = await oneImagePromise;
    expect(oneImageMap.size).toBe(1);
    expect(pendingResolvers.length).toBe(1);

    const switchResolvers: ((val: string | null) => void)[] = [];
    const projection = projectMarkdownToReaderText("Doc body with media.");
    const { unmount } = render(
      <ReaderSurface
        documentKey="doc-media-switch:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={twentySlots}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        readMediaAsDataUri={() =>
          new Promise<string | null>((resolve) => {
            switchResolvers.push(resolve);
          })
        }
      />,
    );
    await waitFor(() => {
      expect(switchResolvers.length).toBe(1);
    });
    unmount();
    switchResolvers[0]?.(validUri);
    await Promise.resolve();
    await Promise.resolve();
    expect(switchResolvers.length).toBe(1);
  });

  test("[criterion:READ-4] [criterion:READ-5] renders standalone image caption once while preserving canonical offsets", () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const markdown = `![Photo](almetia-media:${MEDIA_BLOCK_UUID})`;
    const projection = projectMarkdownToReaderText(markdown);
    const slot = projection.media[0];
    expect(slot).toBeDefined();
    if (slot === undefined) return;

    const built = buildReaderWebViewHtml({
      documentKey: "doc-single-caption",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: slot.id,
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: slot.anchorOffset,
          alt: slot.alt,
          placement: slot.placement,
          localPath: "file:///cache/photo.png",
          width: 400,
          height: 300,
          state: "cached",
        },
      ],
      mediaDataUris: new Map([[MEDIA_BLOCK_UUID, validUri]]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    const dom = new JSDOM(built.html);
    const prose = dom.window.document.getElementById("reader-prose");
    const visibleText = prose?.textContent ?? "";
    expect(visibleText.match(/Photo/g)?.length).toBe(1);
    expect(dom.window.document.querySelectorAll("figcaption").length).toBe(0);
    const blockEl = dom.window.document.querySelector("[data-reader-block-id]");
    expect(blockEl?.textContent).toBe("Photo");
    expect(blockEl?.getAttribute("data-reader-block-start")).toBe("0");
    expect(blockEl?.getAttribute("data-reader-block-end")).toBe("5");
    dom.window.close();

    const missingBuilt = buildReaderWebViewHtml({
      documentKey: "doc-single-caption-missing",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: slot.id,
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: slot.anchorOffset,
          alt: slot.alt,
          placement: slot.placement,
          localPath: null,
          width: 400,
          height: 300,
          state: "missing",
        },
      ],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });
    const missingDom = new JSDOM(missingBuilt.html);
    const missingProseText =
      missingDom.window.document.getElementById("reader-prose")?.textContent ??
      "";
    expect(missingProseText.match(/Photo/g)?.length).toBe(1);
    missingDom.window.close();

    const { dom: brokenDom } = createJsdomForWebView(built.html);
    const cachedImg = brokenDom.window.document.querySelector(
      `[data-media-id="${MEDIA_BLOCK_UUID}"] img`,
    );
    cachedImg?.dispatchEvent(new brokenDom.window.Event("error"));
    const brokenProseText =
      brokenDom.window.document.getElementById("reader-prose")?.textContent ??
      "";
    expect(brokenProseText.match(/Photo/g)?.length).toBe(1);
    brokenDom.window.close();
  });

  test("RN fallback ReaderSurface encodes and restores UTF-16 passage progress symmetrically without bookmark drift", () => {
    const shortParagraph = "A short field note.";
    const longParagraph =
      "Reading at a different screen width changes how many lines a paragraph occupies. "
        .repeat(8)
        .trim();
    const markdown = [
      ...Array.from({ length: 150 }, () => shortParagraph),
      ...Array.from({ length: 28 }, () => longParagraph),
    ].join("\n\n");
    const projection = projectMarkdownToReaderText(markdown);

    const blockLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let y = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 150 ? 42.6 : 467.75;
      blockLayouts.set(block.id, { y, height });
      y += height;
    }
    const contentHeight = Math.round(y);
    const viewportHeight = 667;
    const lineHeight = 28;
    const block150 = projection.blocks[150];
    const block150Layout =
      block150 !== undefined ? blockLayouts.get(block150.id) : undefined;
    expect(block150).toBeDefined();
    expect(block150Layout).toBeDefined();
    if (block150 === undefined || block150Layout === undefined) return;

    const reported = resolveFallbackProgressFromScrollY({
      scrollY: block150Layout.y,
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts,
      contentHeight,
      viewportHeight,
      lineHeight,
    });
    expect(reported.scrollable).toBe(true);
    expect(reported.progress).toBeCloseTo(
      block150.startOffset / projection.plainText.length,
      3,
    );

    const restored = resolveFallbackScrollTargetY({
      offset: Math.round(reported.progress * projection.plainText.length),
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts,
      contentHeight,
      viewportHeight,
      lineHeight,
    });
    expect(restored?.exact).toBe(true);
    expect(Math.abs((restored?.targetY ?? 0) - block150Layout.y)).toBeLessThan(
      2,
    );

    const shortResult = resolveFallbackProgressFromScrollY({
      scrollY: 3,
      plainTextLength: 5,
      blocks: projection.blocks.slice(0, 1),
      blockLayouts,
      contentHeight: 140,
      viewportHeight: 667,
      lineHeight,
    });
    expect(shortResult).toEqual({ progress: 0, scrollable: false });
  });

  test("[criterion:READ-7] image-only reflow preserves visual scroll position instead of jumping to trailing empty block", () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const mediaSlots = Array.from({ length: 8 }, (_, idx) => ({
      id: `slot-${String(idx)}`,
      mediaId: `11111111-1111-4111-8111-11111111110${String(idx)}`,
      blockId: null,
      afterBlockIndex: -1,
      anchorOffset: 0,
      alt: `Image ${String(idx + 1)}`,
      placement: "block" as const,
      markdownRange: { start: 0, end: 0 },
    }));
    const media = mediaSlots.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: 0,
      alt: slot.alt,
      placement: "block" as const,
      localPath: `file:///cache/${slot.id}.png`,
      width: 400,
      height: 300,
      state: "cached" as const,
    }));
    const mediaDataUris = new Map(
      mediaSlots.map((slot) => [slot.mediaId, validUri]),
    );
    const emptyBlocks = [
      {
        id: "block-empty-tail",
        kind: "paragraph" as const,
        text: "",
        startOffset: 0,
        endOffset: 0,
      },
    ];

    const built = buildReaderWebViewHtml({
      documentKey: "doc-image-only-reflow",
      plainText: "",
      blocks: emptyBlocks,
      mediaSlots,
      media,
      mediaDataUris,
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 335,
      maxContentWidth: 680,
    });

    const { dom } = createJsdomForWebView(built.html);
    let currentScrollY = 0;
    const viewportHeight = 667;
    const slotHeight = 310;
    const totalContentHeight = slotHeight * 8 + 691;
    Object.defineProperty(dom.window, "innerHeight", {
      value: viewportHeight,
      configurable: true,
    });
    Object.defineProperty(dom.window.document.documentElement, "scrollHeight", {
      get: () => totalContentHeight,
      configurable: true,
    });
    Object.defineProperty(dom.window, "scrollY", {
      get: () => currentScrollY,
      configurable: true,
    });
    Object.defineProperty(dom.window, "scrollTo", {
      value: (arg: unknown) => {
        if (typeof arg === "number") {
          currentScrollY = arg;
          return;
        }
        const rec = toRecord(arg);
        if (typeof rec?.top === "number") {
          currentScrollY = rec.top;
        }
      },
      configurable: true,
    });

    const figures = dom.window.document.querySelectorAll(
      "[data-reader-media-slot]",
    );
    expect(figures.length).toBe(8);
    figures.forEach((el, idx) => {
      el.getBoundingClientRect = () => ({
        top: idx * slotHeight - currentScrollY,
        bottom: (idx + 1) * slotHeight - currentScrollY,
        left: 0,
        right: 335,
        width: 335,
        height: slotHeight,
        x: 0,
        y: idx * slotHeight - currentScrollY,
        toJSON: () => ({}),
      });
    });
    const tailBlock = dom.window.document.querySelector(
      "[data-reader-block-id]",
    );
    expect(tailBlock).not.toBeNull();
    if (tailBlock !== null) {
      tailBlock.getBoundingClientRect = () => ({
        top: 8 * slotHeight - currentScrollY,
        bottom: 8 * slotHeight + 24 - currentScrollY,
        left: 0,
        right: 335,
        width: 335,
        height: 24,
        x: 0,
        y: 8 * slotHeight - currentScrollY,
        toJSON: () => ({}),
      });
    }

    const readerApi = toRecord(Reflect.get(dom.window, "__almetiaReader"));
    const jumpToFn = readerApi?.jumpTo;
    const applyUpdateFn = readerApi?.applyUpdate;
    expect(typeof jumpToFn).toBe("function");
    expect(typeof applyUpdateFn).toBe("function");

    if (typeof jumpToFn === "function") {
      jumpToFn({ requestId: 1, progress: 0.5 });
    }
    const yBeforeReflow = currentScrollY;
    expect(yBeforeReflow).toBeGreaterThan(1000);
    expect(yBeforeReflow).toBeLessThan(1500);

    if (typeof applyUpdateFn === "function") {
      applyUpdateFn({ fontSize: 23, horizontalMargin: 32 });
    }
    expect(Math.abs(currentScrollY - yBeforeReflow)).toBeLessThan(50);
    dom.window.close();
  });

  test("[criterion:READ-4] rejects corrupt PNG IDAT payloads and swaps corrupt zlib PNGs to a retry control", async () => {
    const corruptFfPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0b, 0x49, 0x44, 0x41, 0x54, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0xff, 0xff, 0xff, 0xff, 0x9a, 0x7c, 0x76, 0xc2, 0x00, 0x00, 0x00, 0x00,
      0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    expect(encodeBoundedMediaDataUri(corruptFfPng)).toBeNull();

    const headerOnlyPng = VALID_PNG_BYTES.slice(0, 33);
    expect(encodeBoundedMediaDataUri(headerOnlyPng)).toBeNull();

    const corruptDeflatePng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x01, 0x02, 0x00, 0xfd, 0xff,
      0x00, 0x00, 0x00, 0x01, 0xb2, 0x6e, 0x0b, 0x70, 0x00, 0x00, 0x00, 0x00,
      0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const corruptUri = `data:image/png;base64,${Buffer.from(corruptDeflatePng).toString("base64")}`;
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const projection = projectMarkdownToReaderText(
      `![Corrupt](almetia-media:${MEDIA_BLOCK_UUID})\n\n![Intact](almetia-media:${MEDIA_RETRY_UUID})`,
    );
    const slotCorrupt = projection.media[0];
    const slotIntact = projection.media[1];
    expect(slotCorrupt).toBeDefined();
    expect(slotIntact).toBeDefined();
    if (slotCorrupt === undefined || slotIntact === undefined) return;

    const built = buildReaderWebViewHtml({
      documentKey: "doc-corrupt-png",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [
        {
          id: slotCorrupt.id,
          mediaId: MEDIA_BLOCK_UUID,
          anchorOffset: slotCorrupt.anchorOffset,
          alt: slotCorrupt.alt,
          placement: slotCorrupt.placement,
          localPath: "file:///cache/corrupt.png",
          width: 1,
          height: 1,
          state: "cached",
        },
        {
          id: slotIntact.id,
          mediaId: MEDIA_RETRY_UUID,
          anchorOffset: slotIntact.anchorOffset,
          alt: slotIntact.alt,
          placement: slotIntact.placement,
          localPath: "file:///cache/intact.png",
          width: 1,
          height: 1,
          state: "cached",
        },
      ],
      mediaDataUris: new Map([
        [MEDIA_BLOCK_UUID, corruptUri],
        [MEDIA_RETRY_UUID, validUri],
      ]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "ReactNativeWebView", {
          value: { postMessage: () => {} },
          configurable: true,
        });
        Object.defineProperty(window, "DecompressionStream", {
          value: globalThis.DecompressionStream,
          configurable: true,
        });
        Object.defineProperty(window, "Response", {
          value: globalThis.Response,
          configurable: true,
        });
        Object.defineProperty(window, "Blob", {
          value: globalThis.Blob,
          configurable: true,
        });
      },
    });
    await waitFor(() => {
      const retryCorrupt = dom.window.document.querySelector(
        `[data-retry-media-id="${MEDIA_BLOCK_UUID}"]`,
      );
      expect(retryCorrupt).not.toBeNull();
    });
    expect(
      dom.window.document.querySelector(
        `[data-media-id="${MEDIA_RETRY_UUID}"] img`,
      ),
    ).not.toBeNull();
    expect(
      dom.window.document.querySelector(
        `[data-retry-media-id="${MEDIA_RETRY_UUID}"]`,
      ),
    ).toBeNull();
    dom.window.close();
  });

  test("[criterion:READ-4] recreates failed cached image nodes on retry even when prose HTML and signature are unchanged", async () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const projection = projectMarkdownToReaderText(
      `Alpha passage.\n\n![Photo](almetia-media:${MEDIA_BLOCK_UUID})`,
    );
    const slot = projection.media[0];
    expect(slot).toBeDefined();
    if (slot === undefined) return;
    const mediaProps = [
      {
        id: slot.id,
        mediaId: MEDIA_BLOCK_UUID,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: "file:///cache/photo.png",
        width: 400,
        height: 300,
        state: "cached" as const,
      },
    ];
    const mediaDataUris = new Map([[MEDIA_BLOCK_UUID, validUri]]);

    const built = buildReaderWebViewHtml({
      documentKey: "doc-retry-same-sig",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: mediaProps,
      mediaDataUris,
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    const { dom, messages } = createJsdomForWebView(built.html);
    const initialImg = dom.window.document.querySelector(
      `[data-media-id="${MEDIA_BLOCK_UUID}"] img`,
    );
    expect(initialImg).not.toBeNull();
    initialImg?.dispatchEvent(new dom.window.Event("error"));
    expect(
      dom.window.document.querySelectorAll(
        `[data-media-id="${MEDIA_BLOCK_UUID}"] img`,
      ).length,
    ).toBe(0);

    const retryBtn = dom.window.document.querySelector<HTMLButtonElement>(
      `[data-retry-media-id="${MEDIA_BLOCK_UUID}"]`,
    );
    expect(retryBtn).not.toBeNull();
    messages.length = 0;
    retryBtn?.click();
    expect(messages.some((m) => m.type === "retry_media")).toBe(true);

    const firstText = dom.window.document.querySelector(
      "[data-reader-block-id]",
    )?.firstChild;
    if (firstText !== null && firstText !== undefined) {
      const range = dom.window.document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(firstText, 5);
      const sel = dom.window.document.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }

    const { buildReaderProseHtml, buildReaderWebViewUpdateScript } =
      await import("../components/reader/reader-webview-html");
    const rebuilt = buildReaderProseHtml({
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: mediaProps,
      mediaDataUris,
      highlights: [],
      matches: [],
      containerWidth: 340,
    });
    const updateScript = buildReaderWebViewUpdateScript({
      fontSize: DEFAULT_READER_PREFERENCES.fontSize,
      lineHeightMultiple: DEFAULT_READER_PREFERENCES.lineHeightMultiple,
      fontFamily: DEFAULT_READER_PREFERENCES.fontFamily,
      horizontalMargin: 20,
      maxContentWidth: 680,
      textColor: GEIST_MOBILE_PALETTES.light.text,
      mutedColor: GEIST_MOBILE_PALETTES.light.textMuted,
      backgroundColor: GEIST_MOBILE_PALETTES.light.background,
      surfaceColor: GEIST_MOBILE_PALETTES.light.surface,
      borderColor: GEIST_MOBILE_PALETTES.light.border,
      accentColor: GEIST_MOBILE_PALETTES.light.accent,
      proseHtml: rebuilt.proseHtml,
      slotDimensionCss: rebuilt.slotDimensionCss,
    });
    dom.window.eval(updateScript);

    expect(
      dom.window.document.querySelectorAll(
        `[data-media-id="${MEDIA_BLOCK_UUID}"] img`,
      ).length,
    ).toBe(1);
    expect(
      dom.window.document.querySelector(
        `[data-retry-media-id="${MEDIA_BLOCK_UUID}"]`,
      ),
    ).toBeNull();
    expect(dom.window.document.getSelection()?.toString()).toBe("Alpha");
    dom.window.close();

    setTestPlatformOs("android");
    let readCalls = 0;
    const retryCallbacks: string[] = [];
    render(
      <ReaderSurface
        documentKey="doc-retry-surface:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        media={mediaProps}
        mediaSlots={projection.media}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        readMediaAsDataUri={async () => {
          readCalls += 1;
          return validUri;
        }}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onRetryMedia={(mediaId) => {
          retryCallbacks.push(mediaId);
        }}
      />,
    );

    await waitFor(() => {
      expect(readCalls).toBe(1);
    });
    const webView = getActiveMockWebView();
    expect(webView).not.toBeNull();
    const src = toRecord(webView?.props.source);
    const html = typeof src?.html === "string" ? src.html : "";
    const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
    expect(nonce.length).toBeGreaterThan(0);

    const injectedBefore = webView?.injectedScripts.length ?? 0;
    act(() => {
      webView?.sendMessage(
        JSON.stringify({
          type: "retry_media",
          documentKey: "doc-retry-surface:snap-1",
          nonce,
          mediaId: MEDIA_BLOCK_UUID,
        }),
      );
    });
    await waitFor(() => {
      expect(readCalls).toBe(2);
      expect(webView?.injectedScripts.length ?? 0).toBeGreaterThan(
        injectedBefore,
      );
    });
    expect(retryCallbacks).toEqual([MEDIA_BLOCK_UUID]);
  });

  test("[criterion:READ-2] restores legacy scroll-fraction bookmarks via scroll height and emits settled utf16 progress on Android WebView", () => {
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );

    const legacyBuilt = buildReaderWebViewHtml({
      documentKey: "doc-legacy-scroll:snap-1",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0.5165,
      initialProgressUnit: "scroll",
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    const posted: string[] = [];
    const scrollCalls: number[] = [];
    let curY = 0;
    const dom = new JSDOM(legacyBuilt.html, {
      runScripts: "dangerously",
      beforeParse(win) {
        Object.defineProperty(win, "innerHeight", {
          configurable: true,
          value: 800,
        });
        Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
          configurable: true,
          get: () => 12_480,
        });
        Object.defineProperty(win, "scrollY", {
          configurable: true,
          get: () => curY,
        });
        Reflect.set(win, "scrollTo", (opts: { readonly top?: number }) => {
          curY = opts?.top ?? 0;
          scrollCalls.push(curY);
        });
        Reflect.set(win, "ReactNativeWebView", {
          postMessage(msg: string) {
            posted.push(msg);
          },
        });
      },
    });

    expect(scrollCalls[0]).toBeCloseTo((12_480 - 800) * 0.5165, 1);
    const readyMessages = posted
      .map((raw) =>
        parseReaderWebViewMessage(raw, {
          expectedDocumentKey: "doc-legacy-scroll:snap-1",
          expectedNonce: legacyBuilt.nonce,
          plainText: projection.plainText,
        }),
      )
      .filter((msg) => msg !== null && msg.type === "ready");
    expect(readyMessages.length).toBe(1);
    expect(readyMessages[0]?.scrollable).toBe(true);
    expect(typeof readyMessages[0]?.progress).toBe("number");
    dom.window.close();
  });

  test("[criterion:READ-2] retries React Native fallback initialProgress and progress scrollRequest restoration after target block layout completes", () => {
    setTestPlatformOs("ios");
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );
    const block150 = projection.blocks[150];
    const block0 = projection.blocks[0];
    if (block150 === undefined || block0 === undefined) {
      throw new Error("Expected block 0 and block 150");
    }
    const targetProgress =
      Math.round(
        (block150.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const viewportHeight = 667;
    const contentHeight = 19_487;
    const block150Y = 6_390;
    const settledEvents: {
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];

    const view = render(
      <ReaderSurface
        documentKey="doc-fallback-retry:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={targetProgress}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onInitialProgressSettled={(payload) => {
          settledEvents.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
    });
    const afterProportional = getRecordedScrollCalls();
    expect(afterProportional.length).toBe(1);
    expect(afterProportional[0]?.y).toBeCloseTo(
      (contentHeight - viewportHeight) * targetProgress,
      0,
    );

    act(() => {
      triggerMockViewLayout(`reader-block-${block0.id}`, {
        y: 0,
        height: 42.6,
      });
    });
    expect(getRecordedScrollCalls().length).toBe(1);

    act(() => {
      triggerMockViewLayout(`reader-block-${block150.id}`, {
        y: block150Y,
        height: 467.75,
      });
    });
    const afterExact = getRecordedScrollCalls();
    expect(afterExact.length).toBe(2);
    expect(afterExact[1]?.y).toBeCloseTo(block150Y, 1);
    expect(settledEvents.at(-1)?.scrollable).toBe(true);

    view.unmount();
    resetMobileTestHarness();
    setTestPlatformOs("ios");

    const jumpSettled: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    render(
      <ReaderSurface
        documentKey="doc-fallback-jump-retry:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: targetProgress,
          progressUnit: "utf16",
          requestId: 7,
        }}
        initialProgress={0}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          jumpSettled.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
    });
    expect(getRecordedScrollCalls().length).toBe(1);
    expect(getRecordedScrollCalls()[0]?.y).toBeCloseTo(
      (contentHeight - viewportHeight) * targetProgress,
      0,
    );

    act(() => {
      triggerMockViewLayout(`reader-block-${block150.id}`, {
        y: block150Y,
        height: 467.75,
      });
    });
    expect(getRecordedScrollCalls().length).toBe(2);
    expect(getRecordedScrollCalls()[1]?.y).toBeCloseTo(block150Y, 1);
    expect(jumpSettled.at(-1)).toEqual({
      requestId: 7,
      progress: targetProgress,
      scrollable: true,
    });
  });

  test("[criterion:READ-2] waits for the spanning block before settling a legacy scroll bookmark when a deeper block measures first", () => {
    setTestPlatformOs("ios");
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );
    const block0 = projection.blocks[0];
    const block150 = projection.blocks[150];
    const block160 = projection.blocks[160];
    if (
      block0 === undefined ||
      block150 === undefined ||
      block160 === undefined
    ) {
      throw new Error("Expected blocks 0, 150, and 160");
    }
    const viewportHeight = 667;
    const contentHeight = 19_487;
    const maxScroll = contentHeight - viewportHeight;
    const block150Y = 6_390;
    const legacyProgress =
      Math.round((block150Y / maxScroll) * 10_000) / 10_000;
    const expectedUtf16 =
      Math.round(
        (block150.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const settledEvents: {
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];

    render(
      <ReaderSurface
        documentKey="doc-fallback-legacy-out-of-order:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={legacyProgress}
        initialProgressUnit="scroll"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onInitialProgressSettled={(payload) => {
          settledEvents.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
      triggerMockViewLayout(`reader-block-${block0.id}`, {
        y: 0,
        height: 42.6,
      });
      triggerMockViewLayout(`reader-block-${block160.id}`, {
        y: 11_067,
        height: 467.75,
      });
    });

    expect(settledEvents).toEqual([]);

    act(() => {
      triggerMockViewLayout(`reader-block-${block150.id}`, {
        y: block150Y,
        height: 467.75,
      });
    });

    expect(settledEvents).toEqual([
      {
        progress: expectedUtf16,
        scrollable: true,
      },
    ]);
  });

  test("[criterion:READ-2] defers React Native fallback legacy scrollRequest settlement until the target block measures", () => {
    setTestPlatformOs("ios");
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );
    const block0 = projection.blocks[0];
    const block150 = projection.blocks[150];
    const block160 = projection.blocks[160];
    if (
      block0 === undefined ||
      block150 === undefined ||
      block160 === undefined
    ) {
      throw new Error("Expected blocks 0, 150, and 160");
    }
    const viewportHeight = 667;
    const contentHeight = 19_487;
    const maxScroll = contentHeight - viewportHeight;
    const block150Y = 6_390;
    const legacyProgress =
      Math.round((block150Y / maxScroll) * 10_000) / 10_000;
    const expectedUtf16 =
      Math.round(
        (block150.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const jumpSettled: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];

    render(
      <ReaderSurface
        documentKey="doc-fallback-legacy-jump-defer:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: legacyProgress,
          progressUnit: "scroll",
          requestId: 9,
        }}
        initialProgress={0}
        initialProgressUnit="scroll"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          jumpSettled.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
    });

    expect(getRecordedScrollCalls().length).toBe(1);
    expect(getRecordedScrollCalls()[0]?.y).toBeCloseTo(
      maxScroll * legacyProgress,
      1,
    );
    expect(jumpSettled).toEqual([]);

    act(() => {
      triggerMockViewLayout(`reader-block-${block0.id}`, {
        y: 0,
        height: 42.6,
      });
      triggerMockViewLayout(`reader-block-${block160.id}`, {
        y: 11_067,
        height: 467.75,
      });
    });

    expect(jumpSettled).toEqual([]);

    act(() => {
      triggerMockViewLayout(`reader-block-${block150.id}`, {
        y: block150Y,
        height: 467.75,
      });
    });

    expect(jumpSettled).toEqual([
      {
        requestId: 9,
        progress: expectedUtf16,
        scrollable: true,
      },
    ]);
  });

  test("[criterion:READ-4] streams PNG integrity verification with concurrency 1, caps inflated size, and rejects decompression bombs without Response.arrayBuffer", async () => {
    const { deflateSync } = await import("node:zlib");
    const makePngChunk = (type: string, data: Uint8Array): Uint8Array => {
      const out = new Uint8Array(12 + data.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i += 1) {
        out[4 + i] = type.charCodeAt(i);
      }
      out.set(data, 8);
      return out;
    };
    const buildSyntheticPng = (
      width: number,
      height: number,
      idatPayload: Uint8Array,
    ): string => {
      const sig = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const ihdr = new Uint8Array(13);
      const ihdrView = new DataView(ihdr.buffer);
      ihdrView.setUint32(0, width, false);
      ihdrView.setUint32(4, height, false);
      ihdr[8] = 8;
      ihdr[9] = 6;
      ihdr[10] = 0;
      ihdr[11] = 0;
      ihdr[12] = 0;
      const chunks = [
        sig,
        makePngChunk("IHDR", ihdr),
        makePngChunk("IDAT", idatPayload),
        makePngChunk("IEND", new Uint8Array(0)),
      ];
      const total = chunks.reduce((sum, c) => sum + c.length, 0);
      const bytes = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        bytes.set(c, pos);
        pos += c.length;
      }
      return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
    };

    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;
    const hugePngUri = buildSyntheticPng(
      6000,
      4000,
      new Uint8Array(deflateSync(new Uint8Array(16))),
    );
    const bombPngUri = buildSyntheticPng(
      1,
      1,
      new Uint8Array(deflateSync(new Uint8Array(64 * 1024))),
    );

    const mediaIdA = "11111111-1111-4111-8111-111111111111";
    const mediaIdB = "22222222-2222-4222-8222-222222222222";
    const mediaIdHuge = "33333333-3333-4333-8333-333333333333";
    const mediaIdBomb = "44444444-4444-4444-8444-444444444444";

    const projection = projectMarkdownToReaderText(
      [
        `![A](almetia-media:${mediaIdA})`,
        `![B](almetia-media:${mediaIdB})`,
        `![Huge](almetia-media:${mediaIdHuge})`,
        `![Bomb](almetia-media:${mediaIdBomb})`,
      ].join("\n\n"),
    );
    const built = buildReaderWebViewHtml({
      documentKey: "doc-png-stream-bound",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: projection.media.map((slot) => ({
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: `file:///cache/${slot.mediaId}.png`,
        width: slot.mediaId === mediaIdHuge ? 6000 : 1,
        height: slot.mediaId === mediaIdHuge ? 4000 : 1,
        state: "cached" as const,
      })),
      mediaDataUris: new Map([
        [mediaIdA, validUri],
        [mediaIdB, validUri],
        [mediaIdHuge, hugePngUri],
        [mediaIdBomb, bombPngUri],
      ]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    let activeStreams = 0;
    let maxActiveStreams = 0;
    let totalStreamsCreated = 0;
    let responseCalls = 0;
    let canceledStreams = 0;

    class InstrumentedDecompressionStream {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<BufferSource>;
      constructor(format: "deflate") {
        const inner = new globalThis.DecompressionStream(format);
        totalStreamsCreated += 1;
        activeStreams += 1;
        maxActiveStreams = Math.max(maxActiveStreams, activeStreams);
        let settled = false;
        const release = () => {
          if (!settled) {
            settled = true;
            activeStreams -= 1;
          }
        };
        const innerReader = inner.readable.getReader();
        this.writable = inner.writable;
        this.readable = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const step = await innerReader.read();
              if (step.done) {
                release();
                controller.close();
                return;
              }
              controller.enqueue(step.value);
            } catch (err) {
              release();
              controller.error(err);
            }
          },
          async cancel(reason) {
            canceledStreams += 1;
            release();
            await innerReader.cancel(reason);
          },
        });
      }
    }

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "ReactNativeWebView", {
          value: { postMessage: () => {} },
          configurable: true,
        });
        Object.defineProperty(window, "DecompressionStream", {
          value: InstrumentedDecompressionStream,
          configurable: true,
        });
        Object.defineProperty(window, "Response", {
          value: class ForbiddenResponse {
            constructor() {
              responseCalls += 1;
              throw new Error("Response.arrayBuffer must not be used");
            }
          },
          configurable: true,
        });
        Object.defineProperty(window, "Blob", {
          value: globalThis.Blob,
          configurable: true,
        });
      },
    });

    await waitFor(() => {
      expect(
        dom.window.document.querySelector(
          `[data-retry-media-id="${mediaIdBomb}"]`,
        ),
      ).not.toBeNull();
      expect(activeStreams).toBe(0);
    });

    expect(responseCalls).toBe(0);
    expect(maxActiveStreams).toBe(1);
    expect(totalStreamsCreated).toBe(3);
    expect(canceledStreams).toBeGreaterThanOrEqual(1);
    expect(
      dom.window.document.querySelector(`[data-media-id="${mediaIdA}"] img`),
    ).not.toBeNull();
    expect(
      dom.window.document.querySelector(`[data-media-id="${mediaIdB}"] img`),
    ).not.toBeNull();
    expect(
      dom.window.document.querySelector(`[data-media-id="${mediaIdHuge}"] img`),
    ).not.toBeNull();
    dom.window.close();
  });

  test("[criterion:READ-7] restores the pre-resize cached passage anchor on WebView resize instead of recapturing post-resize layout", () => {
    const longParagraph =
      "Passage anchoring must hold the exact pre-resize sentence during rotation or split-screen width changes. ".repeat(
        24,
      );
    const projection = projectMarkdownToReaderText(longParagraph);
    const built = buildReaderWebViewHtml({
      documentKey: "doc-resize-anchor",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: [],
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 340,
      maxContentWidth: 680,
    });

    let currentScrollY = 0;
    let wrappedHeight = 2000;
    const messages: Record<string, unknown>[] = [];
    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "innerHeight", {
          value: 667,
          configurable: true,
        });
        Object.defineProperty(window, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
          get: () => wrappedHeight + 200,
          configurable: true,
        });
        Object.defineProperty(window, "scrollTo", {
          value: (arg1: unknown, arg2?: unknown) => {
            if (typeof arg1 === "object" && arg1 !== null && "top" in arg1) {
              const top = Reflect.get(arg1, "top");
              if (typeof top === "number") {
                currentScrollY = Math.max(0, top);
              }
            } else if (typeof arg2 === "number") {
              currentScrollY = Math.max(0, arg2);
            }
          },
          configurable: true,
        });
        Object.defineProperty(window, "ReactNativeWebView", {
          value: {
            postMessage: (raw: string) => {
              const parsed = JSON.parse(raw);
              if (typeof parsed === "object" && parsed !== null) {
                messages.push(parsed);
              }
            },
          },
          configurable: true,
        });
      },
    });

    const blockEl = dom.window.document.querySelector("[data-reader-block-id]");
    expect(blockEl).not.toBeNull();
    if (blockEl === null) return;
    Object.defineProperty(blockEl, "getBoundingClientRect", {
      value: () => ({
        top: 16 - currentScrollY,
        bottom: 16 + wrappedHeight - currentScrollY,
        left: 0,
        right: 340,
        width: 340,
        height: wrappedHeight,
        x: 0,
        y: 16 - currentScrollY,
        toJSON: () => ({}),
      }),
      configurable: true,
    });

    currentScrollY = 800;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    const preResizeOffset = Math.floor(
      ((12 - (16 - 800)) / 2000) * projection.plainText.length,
    );
    expect(preResizeOffset).toBeGreaterThan(500);

    wrappedHeight = 1000;
    messages.length = 0;
    dom.window.dispatchEvent(new dom.window.Event("resize"));

    const reflowMsg = messages.find((m) => m.type === "reflow_done");
    expect(reflowMsg).toBeDefined();
    expect(reflowMsg?.anchorOffset).toBe(preResizeOffset);
    const expectedPostResizeY = Math.round(
      16 + (preResizeOffset / projection.plainText.length) * (1000 - 24) - 12,
    );
    expect(Math.abs(currentScrollY - expectedPostResizeY)).toBeLessThanOrEqual(
      12,
    );
    dom.window.close();
  });

  test("[criterion:READ-2] preserves legacy baseline conversion in React Native fallback after a user drag interrupts initial restore", () => {
    setTestPlatformOs("ios");
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );
    const block150 = projection.blocks[150];
    const block160 = projection.blocks[160];
    if (block150 === undefined || block160 === undefined) {
      throw new Error("Expected blocks 150 and 160");
    }
    const viewportHeight = 667;
    const contentHeight = 19_487;
    const maxScroll = contentHeight - viewportHeight;
    const block150Y = 6_390;
    const legacyProgress =
      Math.round((block150Y / maxScroll) * 10_000) / 10_000;
    const expectedUtf16 =
      Math.round(
        (block150.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const settledEvents: {
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    const scrollProgressEvents: number[] = [];

    render(
      <ReaderSurface
        documentKey="doc-fallback-drag-interrupt:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={legacyProgress}
        initialProgressUnit="scroll"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollProgressEvents.push(progress);
        }}
        onInitialProgressSettled={(payload) => {
          settledEvents.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
    });
    const scrollCallsBeforeDrag = getRecordedScrollCalls().length;
    expect(settledEvents).toEqual([]);

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockViewLayout(`reader-block-${block160.id}`, {
        y: 11_067,
        height: 467.75,
      });
      triggerMockScrollViewScroll({
        y: 11_067,
        contentHeight,
        viewportHeight,
      });
    });
    expect(scrollProgressEvents.length).toBeGreaterThanOrEqual(1);
    expect(settledEvents).toEqual([]);

    act(() => {
      triggerMockViewLayout(`reader-block-${block150.id}`, {
        y: block150Y,
        height: 467.75,
      });
    });

    expect(getRecordedScrollCalls().length).toBe(scrollCallsBeforeDrag);
    expect(settledEvents).toEqual([
      {
        progress: expectedUtf16,
        scrollable: true,
      },
    ]);
  });

  test("[criterion:READ-2] does not report 100% progress when scrolling onto an unmeasured block in React Native fallback", () => {
    setTestPlatformOs("ios");
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [...longParagraphs, ...shortParagraphs].join("\n\n"),
    );
    const block18 = projection.blocks[18];
    const block19 = projection.blocks[19];
    const block23 = projection.blocks[23];
    const block24 = projection.blocks[24];
    if (
      block18 === undefined ||
      block19 === undefined ||
      block23 === undefined ||
      block24 === undefined
    ) {
      throw new Error("Expected blocks 18, 19, 23, and 24");
    }
    const viewportHeight = 600;
    const contentHeight = 16_700;
    const partialLayouts = new Map([
      [block18.id, { y: 18 * 360, height: 360 }],
      [block23.id, { y: 23 * 360, height: 360 }],
    ]);

    const pureResult = resolveFallbackProgressFromScrollY({
      scrollY: 8_652,
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: partialLayouts,
      contentHeight,
      viewportHeight,
      lineHeight: 28,
    });
    expect(pureResult.scrollable).toBe(true);
    expect(pureResult.progress).toBeLessThan(0.9);

    const scrollEvents: {
      readonly progress: number;
      readonly direction?: string;
    }[] = [];

    render(
      <ReaderSurface
        documentKey="doc-fallback-unmeasured-block24:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="utf16"
        legacySavedProgress={0.5165}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          scrollEvents.push({ progress, direction: meta?.direction });
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: viewportHeight });
      triggerMockScrollViewContentSize(375, contentHeight);
      triggerMockViewLayout(`reader-block-${block18.id}`, {
        y: 18 * 360,
        height: 360,
      });
      triggerMockViewLayout(`reader-block-${block19.id}`, {
        y: 19 * 360,
        height: 360,
      });
      triggerMockViewLayout(`reader-block-${block23.id}`, {
        y: 23 * 360,
        height: 360,
      });
    });

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 19 * 360 + 20,
        contentHeight,
        viewportHeight,
      });
    });
    expect(scrollEvents.length).toBe(1);
    expect(scrollEvents[0]?.progress).toBeLessThan(0.7);

    act(() => {
      triggerMockScrollViewScroll({
        y: 8_652,
        contentHeight,
        viewportHeight,
      });
    });
    expect(scrollEvents.length).toBe(1);
    expect(scrollEvents.some((evt) => evt.progress >= 0.99)).toBe(false);

    act(() => {
      triggerMockViewLayout(`reader-block-${block24.id}`, {
        y: 24 * 360,
        height: 360,
      });
    });
    expect(scrollEvents.length).toBe(2);
    expect(scrollEvents[1]?.progress).toBeGreaterThan(0.74);
    expect(scrollEvents[1]?.progress).toBeLessThan(0.84);
  });

  test("[criterion:READ-7] preserves the visible image slot across resize and update in a mixed text-and-media Document", () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const mediaIds = Array.from(
      { length: 11 },
      (_, idx) =>
        `55555555-5555-4555-8555-${String(idx + 1).padStart(12, "0")}`,
    );
    const markdown = [
      "Opening note before the gallery.",
      ...mediaIds.map((id) => `![](almetia-media:${id})`),
      "Closing note after the gallery.",
    ].join("\n\n");
    const projection = projectMarkdownToReaderText(markdown);
    expect(projection.plainText.length).toBeGreaterThan(0);
    expect(projection.media.length).toBe(11);

    const mediaDataUris = new Map(mediaIds.map((id) => [id, validUri]));
    const built = buildReaderWebViewHtml({
      documentKey: "doc-mixed-gallery-resize",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: projection.media.map((slot, idx) => ({
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: `file:///cache/img-${String(idx)}.png`,
        width: idx === 0 ? 6000 : 96,
        height: idx === 0 ? 4000 : 128,
        state: "cached" as const,
      })),
      mediaDataUris,
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 375,
      maxContentWidth: 680,
    });

    let currentScrollY = 0;
    let firstImageHeight = 250;
    const smallImageHeight = 160;
    const paraHeight = 40;
    const computeLayout = () => {
      const topPara = { top: 16, height: paraHeight };
      let cursor = topPara.top + topPara.height + 16;
      const slotRects: { readonly top: number; readonly height: number }[] = [];
      for (let i = 0; i < 11; i += 1) {
        const h = i === 0 ? firstImageHeight : smallImageHeight;
        slotRects.push({ top: cursor, height: h });
        cursor += h + 16;
      }
      const bottomPara = { top: cursor, height: paraHeight };
      const totalHeight = cursor + paraHeight + 128;
      return { topPara, slotRects, bottomPara, totalHeight };
    };

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "innerHeight", {
          value: 667,
          configurable: true,
        });
        Object.defineProperty(window, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
          get: () => computeLayout().totalHeight,
          configurable: true,
        });
        Object.defineProperty(window, "scrollTo", {
          value: (arg1: unknown, arg2?: unknown) => {
            const maxScroll = Math.max(0, computeLayout().totalHeight - 667);
            const rawTop =
              typeof arg1 === "object" && arg1 !== null && "top" in arg1
                ? Reflect.get(arg1, "top")
                : arg2;
            if (typeof rawTop === "number") {
              currentScrollY = Math.max(0, Math.min(maxScroll, rawTop));
            }
          },
          configurable: true,
        });
        Object.defineProperty(window, "ReactNativeWebView", {
          value: { postMessage: () => {} },
          configurable: true,
        });
      },
    });

    const blocks = dom.window.document.querySelectorAll(
      "[data-reader-block-id]",
    );
    expect(blocks.length).toBe(2);
    const firstBlock = blocks[0];
    const lastBlock = blocks[1];
    if (firstBlock !== undefined) {
      Object.defineProperty(firstBlock, "getBoundingClientRect", {
        value: () => {
          const r = computeLayout().topPara;
          return {
            top: r.top - currentScrollY,
            bottom: r.top + r.height - currentScrollY,
            left: 0,
            right: 340,
            width: 340,
            height: r.height,
            x: 0,
            y: r.top - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
    }
    if (lastBlock !== undefined) {
      Object.defineProperty(lastBlock, "getBoundingClientRect", {
        value: () => {
          const r = computeLayout().bottomPara;
          return {
            top: r.top - currentScrollY,
            bottom: r.top + r.height - currentScrollY,
            left: 0,
            right: 340,
            width: 340,
            height: r.height,
            x: 0,
            y: r.top - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
    }
    const slots = dom.window.document.querySelectorAll(
      "[data-reader-media-slot]",
    );
    expect(slots.length).toBe(11);
    slots.forEach((slotEl, idx) => {
      Object.defineProperty(slotEl, "getBoundingClientRect", {
        value: () => {
          const r = computeLayout().slotRects[idx] ?? { top: 0, height: 160 };
          return {
            top: r.top - currentScrollY,
            bottom: r.top + r.height - currentScrollY,
            left: 0,
            right: 340,
            width: 340,
            height: r.height,
            x: 0,
            y: r.top - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
    });

    const image5Before = computeLayout().slotRects[5];
    expect(image5Before).toBeDefined();
    if (image5Before === undefined) return;
    currentScrollY = image5Before.top + image5Before.height * 0.5 - 12;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));

    firstImageHeight = 366;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const image5AfterFirstResize = computeLayout().slotRects[5];
    expect(image5AfterFirstResize).toBeDefined();
    if (image5AfterFirstResize === undefined) return;
    const expectedYAfterResize =
      image5AfterFirstResize.top + image5AfterFirstResize.height * 0.5 - 12;
    expect(Math.abs(currentScrollY - expectedYAfterResize)).toBeLessThan(8);

    const readerApi = toRecord(Reflect.get(dom.window, "__almetiaReader"));
    const applyUpdateFn = readerApi?.applyUpdate;
    expect(typeof applyUpdateFn).toBe("function");
    if (typeof applyUpdateFn === "function") {
      applyUpdateFn({ fontSize: 19 });
    }
    expect(Math.abs(currentScrollY - expectedYAfterResize)).toBeLessThan(8);

    firstImageHeight = 306;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const image5AfterSecondResize = computeLayout().slotRects[5];
    expect(image5AfterSecondResize).toBeDefined();
    if (image5AfterSecondResize === undefined) return;
    const expectedYAfterSecond =
      image5AfterSecondResize.top + image5AfterSecondResize.height * 0.5 - 12;
    expect(Math.abs(currentScrollY - expectedYAfterSecond)).toBeLessThan(8);

    dom.window.close();
  });

  test("[criterion:READ-2] reserves completed progress 1 until trailing media is passed on React Native fallback and Android WebView", () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;

    const mediaId = "77777777-7777-4777-8777-777777777777";
    const projection = projectMarkdownToReaderText(
      `Opening note.\n\nClosing note.\n\n![](almetia-media:${mediaId})`,
    );
    const block0 = projection.blocks[0];
    const block1 = projection.blocks[1];
    if (block0 === undefined || block1 === undefined) {
      throw new Error("Expected two prose blocks");
    }

    const fallbackLayouts = new Map([
      [block0.id, { y: 0, height: 120 }],
      [block1.id, { y: 140, height: 140 }],
    ]);
    const midFallback = resolveFallbackProgressFromScrollY({
      scrollY: 500,
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: fallbackLayouts,
      contentHeight: 3_200,
      viewportHeight: 800,
      lineHeight: 28,
    });
    expect(midFallback.scrollable).toBe(true);
    expect(midFallback.progress).toBeLessThan(1);

    const endFallback = resolveFallbackProgressFromScrollY({
      scrollY: 2_400,
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: fallbackLayouts,
      contentHeight: 3_200,
      viewportHeight: 800,
      lineHeight: 28,
    });
    expect(endFallback).toEqual({ progress: 1, scrollable: true });

    const built = buildReaderWebViewHtml({
      documentKey: "doc-trailing-media-endpoint",
      plainText: projection.plainText,
      blocks: projection.blocks,
      mediaSlots: projection.media,
      media: projection.media.map((slot) => ({
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: "file:///cache/trailing.png",
        width: 400,
        height: 1200,
        state: "cached" as const,
      })),
      mediaDataUris: new Map([[mediaId, validUri]]),
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 375,
      maxContentWidth: 680,
    });
    let currentScrollY = 0;
    const messages: Record<string, unknown>[] = [];
    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "innerHeight", {
          value: 800,
          configurable: true,
        });
        Object.defineProperty(window, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
          get: () => 3_200,
          configurable: true,
        });
        Object.defineProperty(window, "ReactNativeWebView", {
          value: {
            postMessage: (raw: string) => {
              const parsed = JSON.parse(raw);
              if (typeof parsed === "object" && parsed !== null) {
                messages.push(parsed);
              }
            },
          },
          configurable: true,
        });
      },
    });
    const domBlocks = dom.window.document.querySelectorAll(
      "[data-reader-block-id]",
    );
    domBlocks.forEach((el, idx) => {
      const top = idx === 0 ? 40 : 200;
      Object.defineProperty(el, "getBoundingClientRect", {
        value: () => ({
          top: top - currentScrollY,
          bottom: top + 120 - currentScrollY,
          left: 0,
          right: 340,
          width: 340,
          height: 120,
          x: 0,
          y: top - currentScrollY,
          toJSON: () => ({}),
        }),
        configurable: true,
      });
    });

    currentScrollY = 500;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    const midWebMsg = messages.find((m) => m.type === "scroll_progress");
    expect(midWebMsg).toBeDefined();
    expect(Number(midWebMsg?.progress ?? 1)).toBeLessThan(1);

    messages.length = 0;
    currentScrollY = 2_400;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    const endWebMsg = messages.find((m) => m.type === "scroll_progress");
    expect(endWebMsg?.progress).toBe(1);
    dom.window.close();
  });

  test("[criterion:READ-7] re-anchors the React Native fallback on viewport resize and ignores stale post-resize scroll events without a new drag", () => {
    setTestPlatformOs("ios");
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [...longParagraphs, ...shortParagraphs].join("\n\n"),
    );
    const block18 = projection.blocks[18];
    const block24 = projection.blocks[24];
    const block26 = projection.blocks[26];
    if (
      block18 === undefined ||
      block24 === undefined ||
      block26 === undefined
    ) {
      throw new Error("Expected blocks 18, 24, and 26");
    }
    const expectedBlock24Progress =
      Math.round(
        (block24.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const expectedBlock26Progress =
      Math.round(
        (block26.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const scrollProgressEvents: {
      readonly progress: number;
      readonly direction?: "forward" | "backward" | undefined;
    }[] = [];

    render(
      <ReaderSurface
        documentKey="doc-fallback-resize-reflow:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          scrollProgressEvents.push({
            progress,
            direction: meta?.direction,
          });
        }}
      />,
    );

    const narrowHeight = 16_694;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, narrowHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 360.5 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
    });

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8652,
        contentHeight: narrowHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    expect(scrollProgressEvents.at(-1)?.progress).toBe(expectedBlock24Progress);

    const scrollCallsBeforeResize = getRecordedScrollCalls().length;
    const eventsBeforeResize = scrollProgressEvents.length;

    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 667 });
      triggerMockScrollViewContentSize(1024, 9980);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 120 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
    });

    const resizeScrollCalls = getRecordedScrollCalls().slice(
      scrollCallsBeforeResize,
    );
    expect(resizeScrollCalls.length).toBeGreaterThanOrEqual(1);
    expect(resizeScrollCalls.at(-1)?.y).toBe(24 * 120);

    act(() => {
      triggerMockScrollViewScroll({
        y: 8652,
        contentHeight: 9980,
        viewportHeight: 667,
        width: 1024,
      });
      triggerMockScrollViewScroll({
        y: 24 * 120,
        contentHeight: 9980,
        viewportHeight: 667,
        width: 1024,
      });
    });
    expect(scrollProgressEvents.length).toBe(eventsBeforeResize);

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 26 * 120,
        contentHeight: 9980,
        viewportHeight: 667,
        width: 1024,
      });
    });
    expect(scrollProgressEvents.at(-1)).toEqual({
      progress: expectedBlock26Progress,
      direction: "forward",
    });
  });

  test("[criterion:READ-7] applies the selected compact, comfortable, and wide horizontal margin presets in the React Native fallback", () => {
    setTestPlatformOs("ios");
    const projection = projectMarkdownToReaderText(
      "First paragraph.\n\nSecond paragraph.",
    );
    const { container, rerender } = render(
      <ReaderSurface
        documentKey="doc-fallback-margins:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          horizontalMargin: "compact",
        }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );

    const scrollView = container.querySelector('[data-scrollview="true"]');
    expect(scrollView?.getAttribute("data-content-padding-horizontal")).toBe(
      "12",
    );

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-margins:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          horizontalMargin: "comfortable",
        }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    expect(scrollView?.getAttribute("data-content-padding-horizontal")).toBe(
      "20",
    );

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-margins:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          horizontalMargin: "wide",
        }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    expect(scrollView?.getAttribute("data-content-padding-horizontal")).toBe(
      "32",
    );
  });

  test("[criterion:READ-2] resolves Android WebView legacy bookmarks inside trailing images to the final prose offset instead of zero", () => {
    const validUri = encodeBoundedMediaDataUri(VALID_PNG_BYTES);
    expect(validUri).not.toBeNull();
    if (validUri === null) return;
    const mediaId = "99999999-9999-4999-8999-999999999999";
    const projection = projectMarkdownToReaderText(
      `Opening note.\n\nClosing note before trailing gallery.\n\n![](almetia-media:${mediaId})`,
    );

    for (const mode of ["legacy_rebase", "initial_restore"] as const) {
      const built = buildReaderWebViewHtml({
        documentKey: `doc-android-legacy-trailing-${mode}`,
        plainText: projection.plainText,
        blocks: projection.blocks,
        mediaSlots: projection.media,
        media: projection.media.map((slot) => ({
          id: slot.id,
          mediaId: slot.mediaId,
          anchorOffset: slot.anchorOffset,
          alt: slot.alt,
          placement: slot.placement,
          localPath: "file:///cache/trailing.png",
          width: 400,
          height: 2400,
          state: "cached" as const,
        })),
        mediaDataUris: new Map([[mediaId, validUri]]),
        highlights: [],
        matches: [],
        initialProgress: mode === "initial_restore" ? 0.6 : 0,
        initialProgressUnit: "scroll",
        legacySavedProgress: mode === "legacy_rebase" ? 0.6 : undefined,
        preferences: DEFAULT_READER_PREFERENCES,
        palette: GEIST_MOBILE_PALETTES.light,
        containerWidth: 375,
        maxContentWidth: 680,
      });

      let currentScrollY = 0;
      const messages: Record<string, unknown>[] = [];
      const dom = new JSDOM(built.html, {
        runScripts: "dangerously",
        beforeParse(window) {
          Object.defineProperty(window, "innerHeight", {
            value: 800,
            configurable: true,
          });
          Object.defineProperty(window, "scrollY", {
            get: () => currentScrollY,
            configurable: true,
          });
          Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
            get: () => 3_200,
            configurable: true,
          });
          Object.defineProperty(window, "scrollTo", {
            value: (arg1: unknown, arg2?: unknown) => {
              if (typeof arg1 === "object" && arg1 !== null && "top" in arg1) {
                const top = Reflect.get(arg1, "top");
                if (typeof top === "number") {
                  currentScrollY = Math.max(0, top);
                }
              } else if (typeof arg2 === "number") {
                currentScrollY = Math.max(0, arg2);
              }
            },
            configurable: true,
          });
          Object.defineProperty(window, "ReactNativeWebView", {
            value: {
              postMessage: (raw: string) => {
                const parsed = JSON.parse(raw);
                if (typeof parsed === "object" && parsed !== null) {
                  messages.push(parsed);
                }
              },
            },
            configurable: true,
          });
        },
      });
      const domBlocks = dom.window.document.querySelectorAll(
        "[data-reader-block-id]",
      );
      domBlocks.forEach((el, idx) => {
        const top = idx === 0 ? 40 : 160;
        const height = 120;
        Object.defineProperty(el, "getBoundingClientRect", {
          value: () => ({
            top: top - currentScrollY,
            bottom: top + height - currentScrollY,
            left: 0,
            right: 340,
            width: 340,
            height,
            x: 0,
            y: top - currentScrollY,
            toJSON: () => ({}),
          }),
          configurable: true,
        });
      });

      dom.window.dispatchEvent(new dom.window.Event("load"));
      const readyMsg = messages.find((m) => m.type === "ready");
      expect(readyMsg).toBeDefined();
      expect(readyMsg?.scrollable).toBe(true);
      expect(readyMsg?.progress).toBe(0.999998);
      dom.window.close();
    }

    const manyParagraphs = Array.from(
      { length: 120 },
      (_, idx) => `Paragraph ${String(idx + 1)} short note.`,
    );
    const trailingFigs = Array.from(
      { length: 11 },
      (_, idx) =>
        `![](almetia-media:99999999-9999-4999-8999-${String(idx + 1).padStart(12, "0")})`,
    );
    const longTrailingProjection = projectMarkdownToReaderText(
      [...manyParagraphs, ...trailingFigs].join("\n\n"),
    );
    const mediaMap = new Map<string, string>();
    for (const slot of longTrailingProjection.media) {
      mediaMap.set(slot.mediaId, validUri);
    }
    const longBuilt = buildReaderWebViewHtml({
      documentKey: "doc-android-120-para-trailing-figs",
      plainText: longTrailingProjection.plainText,
      blocks: longTrailingProjection.blocks,
      mediaSlots: longTrailingProjection.media,
      media: longTrailingProjection.media.map((slot) => ({
        id: slot.id,
        mediaId: slot.mediaId,
        anchorOffset: slot.anchorOffset,
        alt: slot.alt,
        placement: slot.placement,
        localPath: "file:///cache/trailing.png",
        width: 96,
        height: 128,
        state: "cached" as const,
      })),
      mediaDataUris: mediaMap,
      highlights: [],
      matches: [],
      initialProgress: 0,
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      containerWidth: 375,
      maxContentWidth: 680,
    });

    let scrollY120 = 0;
    const msgs120: Record<string, unknown>[] = [];
    const dom120 = new JSDOM(longBuilt.html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "innerHeight", {
          value: 667,
          configurable: true,
        });
        Object.defineProperty(window, "scrollY", {
          get: () => scrollY120,
          configurable: true,
        });
        Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
          get: () => 8_000,
          configurable: true,
        });
        Object.defineProperty(window, "ReactNativeWebView", {
          value: {
            postMessage: (raw: string) => {
              const parsed = JSON.parse(raw);
              if (typeof parsed === "object" && parsed !== null) {
                msgs120.push(parsed);
              }
            },
          },
          configurable: true,
        });
      },
    });
    const domBlocks120 = dom120.window.document.querySelectorAll(
      "[data-reader-block-id]",
    );
    domBlocks120.forEach((el, idx) => {
      const top = 16 + idx * 44;
      Object.defineProperty(el, "getBoundingClientRect", {
        value: () => ({
          top: top - scrollY120,
          bottom: top + 36 - scrollY120,
          left: 0,
          right: 340,
          width: 340,
          height: 36,
          x: 0,
          y: top - scrollY120,
          toJSON: () => ({}),
        }),
        configurable: true,
      });
    });

    scrollY120 = 16 + 90 * 44 - 12;
    dom120.window.dispatchEvent(new dom120.window.Event("scroll"));
    const atBlock90 = msgs120
      .filter((m) => m.type === "scroll_progress")
      .at(-1);
    expect(Number(atBlock90?.progress ?? 0)).toBeGreaterThan(0.7);
    expect(Number(atBlock90?.progress ?? 1)).toBeLessThan(0.8);

    scrollY120 = 16 + 120 * 44 + 500;
    dom120.window.dispatchEvent(new dom120.window.Event("scroll"));
    const pastFinalPara = msgs120
      .filter((m) => m.type === "scroll_progress")
      .at(-1);
    expect(pastFinalPara?.progress).toBe(0.999998);
    dom120.window.close();
  });

  test("[criterion:READ-2] renders detached trailing media outside the prose block wrapper so fallback bookmarks reopen above trailing figures", () => {
    setTestPlatformOs("ios");
    const trailingFigs = Array.from(
      { length: 11 },
      (_, idx) =>
        `![](almetia-media:88888888-8888-4888-8888-${String(idx + 1).padStart(12, "0")})`,
    );
    const projection = projectMarkdownToReaderText(
      ["One short paragraph.", ...trailingFigs].join("\n\n"),
    );
    const block0 = projection.blocks[0];
    if (block0 === undefined) {
      throw new Error("Expected block 0");
    }
    const media = projection.media.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: `file:///cache/${slot.mediaId}.png`,
      width: 96,
      height: 128,
      state: "cached" as const,
    }));

    const scrollEvents: number[] = [];
    const { container, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-trailing-media:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={media}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    const blockEl = container.querySelector(
      `[data-testid="reader-block-${block0.id}"]`,
    );
    const scrollEl = container.querySelector('[data-scrollview="true"]');
    expect(blockEl).not.toBeNull();
    expect(scrollEl?.querySelectorAll("img").length).toBe(11);
    expect(blockEl?.querySelectorAll("img").length).toBe(0);

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 667 });
      triggerMockScrollViewContentSize(375, 2153);
      triggerMockViewLayout(`reader-block-${block0.id}`, { y: 16, height: 28 });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 500,
        contentHeight: 2153,
        viewportHeight: 667,
        width: 375,
      });
    });
    expect(scrollEvents.at(-1)).toBe(0.999998);
    unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const reopen = render(
      <ReaderSurface
        documentKey="doc-fallback-trailing-media:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        mediaSlots={projection.media}
        media={media}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.999998}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 667 });
      triggerMockScrollViewContentSize(375, 2153);
      triggerMockViewLayout(`reader-block-${block0.id}`, { y: 16, height: 28 });
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBe(16);
    reopen.unmount();
  });

  test("[criterion:READ-7] waits for post-reflow block layouts before re-anchoring after a fallback font family change", async () => {
    setTestPlatformOs("ios");
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [...longParagraphs, ...shortParagraphs].join("\n\n"),
    );
    const block18 = projection.blocks[18];
    const block24 = projection.blocks[24];
    const block25 = projection.blocks[25];
    if (
      block18 === undefined ||
      block24 === undefined ||
      block25 === undefined
    ) {
      throw new Error("Expected blocks 18, 24, and 25");
    }

    const scrollEvents: number[] = [];
    const { rerender } = render(
      <ReaderSurface
        documentKey="doc-fallback-font-family-reflow:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    const serifHeight = 28 * 360 + 150 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 24 * 360,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    const eventsBeforeFont = scrollEvents.length;
    const scrollCallsBeforeFont = getRecordedScrollCalls().length;
    const monoHeight = 28 * 420 + 150 * 44;

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-font-family-reflow:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 420 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewContentSize(375, monoHeight);
    });

    const fontScrollCalls = getRecordedScrollCalls().slice(
      scrollCallsBeforeFont,
    );
    expect(fontScrollCalls.length).toBeGreaterThanOrEqual(1);
    expect(fontScrollCalls.at(-1)?.y).toBe(24 * 420);
    expect(scrollEvents.length).toBe(eventsBeforeFont);

    const sansNativeLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let sansY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 28 ? 420 : 44;
      sansNativeLayouts.set(`reader-block-${block.id}`, {
        y: sansY,
        height,
      });
      sansY += height;
    }
    setMockMeasureLayoutResolver(
      (testID) => sansNativeLayouts.get(testID) ?? null,
    );
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-font-family-reflow:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "sans" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 25 * 420,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    const expectedBlock25 =
      Math.round(
        (block25.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    expect(scrollEvents.at(-1)).toBe(expectedBlock25);
    setMockMeasureLayoutResolver(null);
  });

  test("[criterion:READ-7] preserves visible detached media position across React Native fallback reflow instead of skipping to the next prose block", () => {
    setTestPlatformOs("ios");
    const leadingMediaId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
    const leadingProjection = projectMarkdownToReaderText(
      `![](almetia-media:${leadingMediaId})\n\nOpening paragraph below leading image.\n\nSecond paragraph.`,
    );
    const leadingBlock0 = leadingProjection.blocks[0];
    const leadingBlock1 = leadingProjection.blocks[1];
    if (leadingBlock0 === undefined || leadingBlock1 === undefined) {
      throw new Error("Expected two blocks after leading media");
    }
    const leadingMedia = leadingProjection.media.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: `file:///cache/${slot.mediaId}.png`,
      width: 340,
      height: 560,
      state: "cached" as const,
    }));

    const leadingScrollEvents: number[] = [];
    const leadingView = render(
      <ReaderSurface
        documentKey="doc-fallback-leading-media-reflow:snap-1"
        plainText={leadingProjection.plainText}
        blocks={leadingProjection.blocks}
        mediaSlots={leadingProjection.media}
        media={leadingMedia}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          leadingScrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2_000);
      triggerMockViewLayout(`reader-block-${leadingBlock0.id}`, {
        y: 600,
        height: 120,
      });
      triggerMockViewLayout(`reader-block-${leadingBlock1.id}`, {
        y: 740,
        height: 120,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 200,
        contentHeight: 2_000,
        viewportHeight: 600,
        width: 375,
      });
    });

    const callsBeforeLeadingReflow = getRecordedScrollCalls().length;
    const eventsBeforeLeadingReflow = leadingScrollEvents.length;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 602 });
      triggerMockScrollViewContentSize(375, 2_002);
    });
    const leadingReflowCalls = getRecordedScrollCalls().slice(
      callsBeforeLeadingReflow,
    );
    expect(leadingReflowCalls.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs((leadingReflowCalls.at(-1)?.y ?? 0) - 200)).toBeLessThan(2);
    expect(leadingScrollEvents.length).toBe(eventsBeforeLeadingReflow);
    leadingView.unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const galleryFigs = Array.from(
      { length: 6 },
      (_, idx) =>
        `![](almetia-media:bbbbbbbb-bbbb-4bbb-8bbb-${String(idx + 1).padStart(12, "0")})`,
    );
    const galleryProjection = projectMarkdownToReaderText(
      ["Intro note.", ...galleryFigs, "Outro note."].join("\n\n"),
    );
    const gBlock0 = galleryProjection.blocks[0];
    const gBlock1 = galleryProjection.blocks[1];
    const slot3 = galleryProjection.media[3];
    if (gBlock0 === undefined || gBlock1 === undefined || slot3 === undefined) {
      throw new Error("Expected gallery blocks and slot 3");
    }
    const galleryMedia = galleryProjection.media.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: `file:///cache/${slot.mediaId}.png`,
      width: 340,
      height: 300,
      state: "cached" as const,
    }));

    const galleryEvents: number[] = [];
    const galleryView = render(
      <ReaderSurface
        documentKey="doc-fallback-gallery-media-reflow:snap-1"
        plainText={galleryProjection.plainText}
        blocks={galleryProjection.blocks}
        mediaSlots={galleryProjection.media}
        media={galleryMedia}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          galleryEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2_800);
      triggerMockViewLayout(`reader-block-${gBlock0.id}`, {
        y: 16,
        height: 40,
      });
      galleryProjection.media.forEach((slot, idx) => {
        triggerMockViewLayout(`reader-media-${slot.id}`, {
          y: 72 + idx * 320,
          height: 300,
        });
      });
      triggerMockViewLayout(`reader-block-${gBlock1.id}`, {
        y: 2_000,
        height: 40,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 72 + 3 * 320 + 150,
        contentHeight: 2_800,
        viewportHeight: 600,
        width: 375,
      });
    });

    const callsBeforeGalleryResize = getRecordedScrollCalls().length;
    const eventsBeforeGalleryResize = galleryEvents.length;
    act(() => {
      triggerMockScrollViewLayout({ width: 768, height: 900 });
      triggerMockScrollViewContentSize(768, 4_200);
      triggerMockViewLayout(`reader-block-${gBlock0.id}`, {
        y: 16,
        height: 32,
      });
      galleryProjection.media.forEach((slot, idx) => {
        triggerMockViewLayout(`reader-media-${slot.id}`, {
          y: 64 + idx * 440,
          height: 420,
        });
      });
      triggerMockViewLayout(`reader-block-${gBlock1.id}`, {
        y: 2_740,
        height: 32,
      });
    });

    const galleryResizeCalls = getRecordedScrollCalls().slice(
      callsBeforeGalleryResize,
    );
    expect(galleryResizeCalls.length).toBeGreaterThanOrEqual(1);
    expect(galleryResizeCalls.at(-1)?.y).toBe(64 + 3 * 440 + 210);
    expect(galleryEvents.length).toBe(eventsBeforeGalleryResize);
    galleryView.unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const midGalleryFigs = Array.from(
      { length: 11 },
      (_, idx) =>
        `![](almetia-media:cccccccc-cccc-4ccc-8ccc-${String(idx + 1).padStart(12, "0")})`,
    );
    const trailingShortParas = Array.from(
      { length: 50 },
      (_, idx) => `Short trailing note ${String(idx + 1)}.`,
    );
    const heightGalleryProjection = projectMarkdownToReaderText(
      [
        "Top paragraph.",
        ...midGalleryFigs,
        "After gallery.",
        ...trailingShortParas,
      ].join("\n\n"),
    );
    const hgBlock0 = heightGalleryProjection.blocks[0];
    const hgBlock1 = heightGalleryProjection.blocks[1];
    if (hgBlock0 === undefined || hgBlock1 === undefined) {
      throw new Error("Expected gallery surrounding blocks");
    }
    const hgMedia = heightGalleryProjection.media.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: `file:///cache/${slot.mediaId}.png`,
      width: 96,
      height: 128,
      state: "cached" as const,
    }));
    const hgEvents: number[] = [];
    const hgView = render(
      <ReaderSurface
        documentKey="doc-fallback-gallery-height-change:snap-1"
        plainText={heightGalleryProjection.plainText}
        blocks={heightGalleryProjection.blocks}
        mediaSlots={heightGalleryProjection.media}
        media={hgMedia}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          hgEvents.push(progress);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 667 });
      triggerMockScrollViewContentSize(375, 4_500);
      triggerMockViewLayout(`reader-block-${hgBlock0.id}`, {
        y: 16,
        height: 32,
      });
      triggerMockViewLayout(`reader-block-${hgBlock1.id}`, {
        y: 2_050,
        height: 32,
      });
      for (let i = 2; i < heightGalleryProjection.blocks.length; i += 1) {
        const b = heightGalleryProjection.blocks[i];
        if (b === undefined) continue;
        triggerMockViewLayout(`reader-block-${b.id}`, {
          y: 2_094 + (i - 2) * 44,
          height: 32,
        });
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 500,
        contentHeight: 4_500,
        viewportHeight: 667,
        width: 375,
      });
    });
    const callsBeforeHeight = getRecordedScrollCalls().length;
    const eventsBeforeHeight = hgEvents.length;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
    });
    const heightCalls = getRecordedScrollCalls().slice(callsBeforeHeight);
    expect(heightCalls.length).toBeGreaterThanOrEqual(1);
    expect(heightCalls.at(-1)?.y).toBe(500);
    expect(hgEvents.length).toBe(eventsBeforeHeight);
    hgView.unmount();
  });

  test("[criterion:READ-7] defers fallback drag progress during partial font-family reflow instead of mixing old and new block layouts", () => {
    setTestPlatformOs("ios");
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [...longParagraphs, ...shortParagraphs].join("\n\n"),
    );
    const block18 = projection.blocks[18];
    const block25 = projection.blocks[25];
    if (block18 === undefined || block25 === undefined) {
      throw new Error("Expected blocks 18 and 25");
    }
    const expectedBlock25Progress =
      Math.round(
        (block25.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const scrollEvents: number[] = [];
    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-mid-font-drag:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    const serifHeight = 28 * 360 + 150 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8652,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    const eventsBeforeMono = scrollEvents.length;
    const monoHeight = 28 * 420 + 150 * 44;

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-mid-font-drag:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: block18.startOffset, requestId: 1 }}
        initialProgress={0}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5165}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, monoHeight);
      let cursorY = 0;
      for (let i = 0; i <= 24; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height: 420,
        });
        cursorY += 420;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 25 * 420,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono);

    act(() => {
      let cursorY = 25 * 420;
      for (let i = 25; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 28 ? 420 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono + 1);
    expect(scrollEvents.at(-1)).toBe(expectedBlock25Progress);
    unmount();
  });

  test("[criterion:READ-7] saves fallback drags in unchanged prefix paragraphs after a font-family reflow while still deferring stale downstream blocks", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block8 = projection.blocks[8];
    const block10 = projection.blocks[10];
    const block25 = projection.blocks[25];
    if (
      block8 === undefined ||
      block10 === undefined ||
      block25 === undefined
    ) {
      throw new Error("Expected blocks 8, 10, and 25");
    }
    const expectedBlock8Progress =
      Math.round(
        (block8.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const expectedBlock25Progress =
      Math.round(
        (block25.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const scrollEvents: number[] = [];
    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-unchanged-prefix:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    const eventsBeforeMono = scrollEvents.length;
    const monoHeight = 10 * 44 + 28 * 420 + 140 * 44;

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-unchanged-prefix:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, monoHeight);
      let cursorY = 10 * 44;
      for (let i = 10; i <= 24; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height: 420,
        });
        cursorY += 420;
      }
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono);

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8 * 44,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(scrollEvents.length).toBe(eventsBeforeMono);

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 10 * 44 + 15 * 420,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(scrollEvents.length).toBe(eventsBeforeMono);

    act(() => {
      let cursorY = 10 * 44 + 15 * 420;
      for (let i = 25; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i < 38 ? 420 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono + 1);
    expect(scrollEvents.at(-1)).toBe(expectedBlock25Progress);

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8 * 44,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(scrollEvents.length).toBe(eventsBeforeMono + 1);

    const monoPrefixNativeLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let prefixY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i >= 10 && i < 38 ? 420 : 44;
      monoPrefixNativeLayouts.set(`reader-block-${block.id}`, {
        y: prefixY,
        height,
      });
      prefixY += height;
    }
    setMockMeasureLayoutResolver(
      (testID) => monoPrefixNativeLayouts.get(testID) ?? null,
    );
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-unchanged-prefix:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8 * 44,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    expect(scrollEvents.length).toBe(eventsBeforeMono + 2);
    expect(scrollEvents.at(-1)).toBe(expectedBlock8Progress);
    setMockMeasureLayoutResolver(null);

    const grownHeight = 10 * 60 + 28 * 480 + 140 * 60;
    const eventsBeforeGrow = scrollEvents.length;
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-unchanged-prefix:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          fontFamily: "mono",
          fontSize: 22,
        }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, grownHeight);
      triggerMockViewLayout(`reader-block-${block10.id}`, {
        y: 10 * 60,
        height: 480,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 8 * 60,
        contentHeight: grownHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(scrollEvents.length).toBe(eventsBeforeGrow);

    act(() => {
      let cursorY = 0;
      for (let i = 0; i < 10; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height: 60,
        });
        cursorY += 60;
      }
    });

    expect(scrollEvents.length).toBe(eventsBeforeGrow + 1);
    expect(scrollEvents.at(-1)).toBe(expectedBlock8Progress);
    unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const leadingMediaId = "dddddddd-dddd-4ddd-8ddd-000000000001";
    const mediaPrefixProjection = projectMarkdownToReaderText(
      `![](almetia-media:${leadingMediaId})\n\nOpening paragraph.\n\nSecond paragraph.`,
    );
    const mediaSlot0 = mediaPrefixProjection.media[0];
    const mediaBlock0 = mediaPrefixProjection.blocks[0];
    const mediaBlock1 = mediaPrefixProjection.blocks[1];
    if (
      mediaSlot0 === undefined ||
      mediaBlock0 === undefined ||
      mediaBlock1 === undefined
    ) {
      throw new Error("Expected leading media slot and two blocks");
    }
    const mediaPrefixItems = mediaPrefixProjection.media.map((slot) => ({
      id: slot.id,
      mediaId: slot.mediaId,
      anchorOffset: slot.anchorOffset,
      alt: slot.alt,
      placement: slot.placement,
      localPath: `file:///cache/${slot.mediaId}.png`,
      width: 340,
      height: 560,
      state: "cached" as const,
    }));
    const mediaView = render(
      <ReaderSurface
        documentKey="doc-fallback-leading-media-fontsize:snap-1"
        plainText={mediaPrefixProjection.plainText}
        blocks={mediaPrefixProjection.blocks}
        mediaSlots={mediaPrefixProjection.media}
        media={mediaPrefixItems}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2_000);
      triggerMockViewLayout(`reader-media-${mediaSlot0.id}`, {
        y: 16,
        height: 560,
      });
      triggerMockViewLayout(`reader-block-${mediaBlock0.id}`, {
        y: 588,
        height: 80,
      });
      triggerMockViewLayout(`reader-block-${mediaBlock1.id}`, {
        y: 680,
        height: 80,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 296,
        contentHeight: 2_000,
        viewportHeight: 600,
        width: 375,
      });
    });
    const callsBeforeFontSize = getRecordedScrollCalls().length;
    mediaView.rerender(
      <ReaderSurface
        documentKey="doc-fallback-leading-media-fontsize:snap-1"
        plainText={mediaPrefixProjection.plainText}
        blocks={mediaPrefixProjection.blocks}
        mediaSlots={mediaPrefixProjection.media}
        media={mediaPrefixItems}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 22 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(375, 2_120);
      triggerMockViewLayout(`reader-block-${mediaBlock0.id}`, {
        y: 588,
        height: 140,
      });
      triggerMockViewLayout(`reader-block-${mediaBlock1.id}`, {
        y: 740,
        height: 140,
      });
    });
    await waitFor(() => {
      const mediaFontSizeCalls =
        getRecordedScrollCalls().slice(callsBeforeFontSize);
      expect(mediaFontSizeCalls.length).toBeGreaterThanOrEqual(1);
      expect(mediaFontSizeCalls.at(-1)?.y).toBe(296);
    });
    mediaView.unmount();
  });

  test("[criterion:READ-7] waits for cancelling prefix height changes instead of certifying stale frames from an unchanged downstream boundary", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block10 = projection.blocks[10];
    const block11 = projection.blocks[11];
    const block12 = projection.blocks[12];
    if (
      block10 === undefined ||
      block11 === undefined ||
      block12 === undefined
    ) {
      throw new Error("Expected blocks 10, 11, and 12");
    }
    const block11StartProgress =
      Math.round(
        (block11.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const scrollEvents: number[] = [];
    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-cancelling-delta:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    const eventsBeforeMono = scrollEvents.length;
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-cancelling-delta:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, serifHeight + 60);
      triggerMockViewLayout(`reader-block-${block12.id}`, {
        y: 1160,
        height: 420,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: serifHeight + 60,
        viewportHeight: 600,
        width: 375,
      });
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono);

    act(() => {
      triggerMockViewLayout(`reader-block-${block10.id}`, {
        y: 440,
        height: 420,
      });
      triggerMockViewLayout(`reader-block-${block11.id}`, {
        y: 860,
        height: 300,
      });
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono + 1);
    const savedProgress = scrollEvents.at(-1) ?? 0;
    expect(savedProgress).toBeLessThan(block11StartProgress);
    const restored = resolveFallbackScrollTargetY({
      offset: Math.round(savedProgress * projection.plainText.length),
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: new Map([
        [block10.id, { y: 440, height: 420 }],
        [block11.id, { y: 860, height: 300 }],
      ]),
      contentHeight: serifHeight + 60,
      viewportHeight: 600,
      lineHeight: Math.round(
        DEFAULT_READER_PREFERENCES.fontSize *
          DEFAULT_READER_PREFERENCES.lineHeightMultiple,
      ),
    });
    expect(Math.abs((restored?.targetY ?? 0) - 800)).toBeLessThanOrEqual(2);
    unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const swapProjection = projectMarkdownToReaderText(
      [
        "First swapped paragraph body.",
        "Second swapped paragraph body.",
        "Third anchor paragraph body.",
      ].join("\n\n"),
    );
    const sb0 = swapProjection.blocks[0];
    const sb1 = swapProjection.blocks[1];
    const sb2 = swapProjection.blocks[2];
    if (sb0 === undefined || sb1 === undefined || sb2 === undefined) {
      throw new Error("Expected three blocks");
    }
    const swapView = render(
      <ReaderSurface
        documentKey="doc-fallback-reflow-swap:snap-1"
        plainText={swapProjection.plainText}
        blocks={swapProjection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 200 });
      triggerMockScrollViewContentSize(375, 700);
      triggerMockViewLayout(`reader-block-${sb0.id}`, { y: 0, height: 100 });
      triggerMockViewLayout(`reader-block-${sb1.id}`, { y: 100, height: 200 });
      triggerMockViewLayout(`reader-block-${sb2.id}`, { y: 300, height: 400 });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 100,
        contentHeight: 700,
        viewportHeight: 200,
        width: 375,
      });
    });
    const callsBeforeSwap = getRecordedScrollCalls().length;
    swapView.rerender(
      <ReaderSurface
        documentKey="doc-fallback-reflow-swap:snap-1"
        plainText={swapProjection.plainText}
        blocks={swapProjection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(375, 760);
      triggerMockViewLayout(`reader-block-${sb2.id}`, { y: 300, height: 460 });
    });
    expect(getRecordedScrollCalls().slice(callsBeforeSwap).length).toBe(0);
    act(() => {
      triggerMockViewLayout(`reader-block-${sb0.id}`, { y: 0, height: 200 });
      triggerMockViewLayout(`reader-block-${sb1.id}`, { y: 200, height: 100 });
    });
    const swapCalls = getRecordedScrollCalls().slice(callsBeforeSwap);
    expect(swapCalls.length).toBeGreaterThanOrEqual(1);
    expect(swapCalls.at(-1)?.y).toBe(200);
    swapView.unmount();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const nativeLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let yCursor = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const b = projection.blocks[i];
      if (b === undefined) continue;
      const h =
        i === 10 || i === 12
          ? 420
          : i === 11
            ? 300
            : i >= 10 && i < 38
              ? 360
              : 44;
      nativeLayouts.set(`reader-block-${b.id}`, { y: yCursor, height: h });
      yCursor += h;
    }
    setMockMeasureLayoutResolver((testID) => nativeLayouts.get(testID) ?? null);
    const nativeEvents: number[] = [];
    const nativeView = render(
      <ReaderSurface
        documentKey="doc-fallback-native-measure-layout:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          nativeEvents.push(progress);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let initY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const b = projection.blocks[i];
        if (b === undefined) continue;
        const h = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${b.id}`, { y: initY, height: h });
        initY += h;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    const nativeBefore = nativeEvents.length;
    nativeView.rerender(
      <ReaderSurface
        documentKey="doc-fallback-native-measure-layout:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          nativeEvents.push(progress);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(375, serifHeight + 60);
      triggerMockViewLayout(`reader-block-${block12.id}`, {
        y: 1160,
        height: 420,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: serifHeight + 60,
        viewportHeight: 600,
        width: 375,
      });
    });
    expect(nativeEvents.length).toBe(nativeBefore + 1);
    expect(nativeEvents.at(-1) ?? 1).toBeLessThan(block11StartProgress);
    nativeView.unmount();
  });

  test("[criterion:READ-7] supersedes tentative fallback progress and reflow when delayed current-epoch frames arrive after the quiet-settle window", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block10 = projection.blocks[10];
    const block11 = projection.blocks[11];
    const block12 = projection.blocks[12];
    if (
      block10 === undefined ||
      block11 === undefined ||
      block12 === undefined
    ) {
      throw new Error("Expected blocks 10, 11, and 12");
    }
    const block11StartProgress =
      Math.round(
        (block11.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const { createDocumentBoundProgressController } =
      await import("../lib/reader-anchors");
    const committed: number[] = [];
    const controller = createDocumentBoundProgressController({
      delayMs: 450,
      onCommit: ({ progress, resolve }) => {
        committed.push(progress);
        resolve();
      },
    });
    controller.openDocument("doc-delayed-frames", 0, true);

    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-delayed-frames:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );

    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 480));
    });
    const commitsBeforeMono = committed.length;
    expect(commitsBeforeMono).toBe(1);

    rerender(
      <ReaderSurface
        documentKey="doc-delayed-frames:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, serifHeight + 60);
      triggerMockViewLayout(`reader-block-${block12.id}`, {
        y: 1160,
        height: 420,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: serifHeight + 60,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    act(() => {
      triggerMockViewLayout(`reader-block-${block10.id}`, {
        y: 440,
        height: 420,
      });
      triggerMockViewLayout(`reader-block-${block11.id}`, {
        y: 860,
        height: 300,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });

    const monoCommits = committed.slice(commitsBeforeMono);
    expect(monoCommits.length).toBe(1);
    const savedProgress = monoCommits[0] ?? 1;
    expect(savedProgress).toBeLessThan(block11StartProgress);
    const restored = resolveFallbackScrollTargetY({
      offset: Math.round(savedProgress * projection.plainText.length),
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: new Map([
        [block10.id, { y: 440, height: 420 }],
        [block11.id, { y: 860, height: 300 }],
      ]),
      contentHeight: serifHeight + 60,
      viewportHeight: 600,
      lineHeight: Math.round(
        DEFAULT_READER_PREFERENCES.fontSize *
          DEFAULT_READER_PREFERENCES.lineHeightMultiple,
      ),
    });
    expect(Math.abs((restored?.targetY ?? 0) - 800)).toBeLessThanOrEqual(2);
    controller.cancelPending();
    unmount();
  });

  test("[criterion:READ-7] queries measureLayout or waits when a drag happens before the first font-family layout callback arrives", () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block10 = projection.blocks[10];
    const block11 = projection.blocks[11];
    if (block10 === undefined || block11 === undefined) {
      throw new Error("Expected blocks 10 and 11");
    }
    const block11StartProgress =
      Math.round(
        (block11.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    const monoNativeLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let yCursor = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const b = projection.blocks[i];
      if (b === undefined) continue;
      const h = i === 10 ? 420 : i === 11 ? 300 : i >= 10 && i < 38 ? 360 : 44;
      monoNativeLayouts.set(`reader-block-${b.id}`, { y: yCursor, height: h });
      yCursor += h;
    }
    setMockMeasureLayoutResolver(
      (testID) => monoNativeLayouts.get(testID) ?? null,
    );

    const scrollEvents: number[] = [];
    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-drag-before-layout:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    const eventsBeforeMono = scrollEvents.length;
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-drag-before-layout:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress) => {
          scrollEvents.push(progress);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    expect(scrollEvents.length).toBe(eventsBeforeMono + 1);
    const savedProgress = scrollEvents.at(-1) ?? 1;
    expect(savedProgress).toBeLessThan(block11StartProgress);
    const restored = resolveFallbackScrollTargetY({
      offset: Math.round(savedProgress * projection.plainText.length),
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: new Map([
        [block10.id, { y: 440, height: 420 }],
        [block11.id, { y: 860, height: 300 }],
      ]),
      contentHeight: serifHeight,
      viewportHeight: 600,
      lineHeight: Math.round(
        DEFAULT_READER_PREFERENCES.fontSize *
          DEFAULT_READER_PREFERENCES.lineHeightMultiple,
      ),
    });
    expect(Math.abs((restored?.targetY ?? 0) - 800)).toBeLessThanOrEqual(2);
    unmount();
  });

  test("[criterion:READ-7] retries fallback jump confirmation after proportional scroll once post-resize layout signals arrive", () => {
    setTestPlatformOs("ios");
    const p0 = "A".repeat(20);
    const p1 = "B".repeat(80);
    const p2 = "C".repeat(200);
    const projection = projectMarkdownToReaderText([p0, p1, p2].join("\n\n"));
    const b0 = projection.blocks[0];
    const b1 = projection.blocks[1];
    const b2 = projection.blocks[2];
    if (b0 === undefined || b1 === undefined || b2 === undefined) {
      throw new Error("Expected three blocks");
    }
    const postResizeNative = new Map<
      string,
      { readonly y: number; readonly height: number }
    >([
      [`reader-block-${b0.id}`, { y: 0, height: 100 }],
      [`reader-block-${b1.id}`, { y: 100, height: 200 }],
      [`reader-block-${b2.id}`, { y: 300, height: 460 }],
    ]);
    setMockMeasureLayoutResolver(
      (testID) => postResizeNative.get(testID) ?? null,
    );

    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-fallback-jump-during-resize:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );

    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 200 });
      triggerMockScrollViewContentSize(375, 700);
      triggerMockViewLayout(`reader-block-${b0.id}`, { y: 0, height: 100 });
      triggerMockViewLayout(`reader-block-${b1.id}`, { y: 100, height: 200 });
      triggerMockViewLayout(`reader-block-${b2.id}`, { y: 300, height: 400 });
    });

    act(() => {
      triggerMockScrollViewLayout({ width: 320, height: 200 });
    });

    rerender(
      <ReaderSurface
        documentKey="doc-fallback-jump-during-resize:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: b1.startOffset, requestId: 2 }}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(320, 760);
      triggerMockViewLayout(`reader-block-${b2.id}`, { y: 300, height: 460 });
    });

    expect(getRecordedScrollCalls().at(-1)?.y).toBe(100);

    const b1Progress =
      Math.round((b1.startOffset / projection.plainText.length) * 1_000_000) /
      1_000_000;
    act(() => {
      triggerMockScrollViewLayout({ width: 300, height: 200 });
    });
    rerender(
      <ReaderSurface
        documentKey="doc-fallback-jump-during-resize:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{ offset: 0, progress: b1Progress, requestId: 3 }}
        initialProgress={0}
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(300, 780);
      triggerMockViewLayout(`reader-block-${b2.id}`, { y: 300, height: 480 });
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBe(100);
    unmount();
  });

  test("[criterion:READ-7] reconciles tentative fallback progress across a second drag after quiet settle", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block10 = projection.blocks[10];
    const block11 = projection.blocks[11];
    if (block10 === undefined || block11 === undefined) {
      throw new Error("Expected blocks 10 and 11");
    }
    const block11StartProgress =
      Math.round(
        (block11.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const { createDocumentBoundProgressController } =
      await import("../lib/reader-anchors");
    const committed: number[] = [];
    const controller = createDocumentBoundProgressController({
      delayMs: 450,
      onCommit: ({ progress, resolve }) => {
        committed.push(progress);
        resolve();
      },
    });
    controller.openDocument("doc-second-drag-tentative", 0, true);

    const { rerender, unmount } = render(
      <ReaderSurface
        documentKey="doc-second-drag-tentative:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );

    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 480));
    });
    const commitsBeforeMono = committed.length;
    expect(commitsBeforeMono).toBe(1);

    rerender(
      <ReaderSurface
        documentKey="doc-second-drag-tentative:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );

    const monoHeight = serifHeight + 60;
    act(() => {
      triggerMockScrollViewContentSize(375, monoHeight);
      let cursorY = 1160;
      for (let i = 12; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i === 12 ? 420 : i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    act(() => {
      triggerMockScrollViewBeginDrag();
      triggerMockViewLayout(`reader-block-${block10.id}`, {
        y: 440,
        height: 420,
      });
      triggerMockViewLayout(`reader-block-${block11.id}`, {
        y: 860,
        height: 300,
      });
      triggerMockScrollViewScroll({
        y: 820,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 520));
    });

    const monoCommits = committed.slice(commitsBeforeMono);
    expect(monoCommits.length).toBe(1);
    const savedProgress = monoCommits[0] ?? 1;
    expect(savedProgress).toBeLessThan(block11StartProgress);
    const restored = resolveFallbackScrollTargetY({
      offset: Math.round(savedProgress * projection.plainText.length),
      plainTextLength: projection.plainText.length,
      blocks: projection.blocks,
      blockLayouts: new Map([
        [block10.id, { y: 440, height: 420 }],
        [block11.id, { y: 860, height: 300 }],
      ]),
      contentHeight: monoHeight,
      viewportHeight: 600,
      lineHeight: Math.round(
        DEFAULT_READER_PREFERENCES.fontSize *
          DEFAULT_READER_PREFERENCES.lineHeightMultiple,
      ),
    });
    expect(Math.abs((restored?.targetY ?? 0) - 820)).toBeLessThanOrEqual(2);
    controller.cancelPending();
    unmount();
  });

  test("[criterion:READ-7] withholds settled fallback saves on close while any downstream run remains layout-inconsistent", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block12 = projection.blocks[12];
    if (block12 === undefined) {
      throw new Error("Expected block 12");
    }

    const { createDocumentBoundProgressController } =
      await import("../lib/reader-anchors");
    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    const monoHeight = serifHeight + 60;

    for (const waitMs of [80, 650] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      const committed: number[] = [];
      const controller = createDocumentBoundProgressController({
        delayMs: 450,
        onCommit: ({ progress, resolve }) => {
          committed.push(progress);
          resolve();
        },
      });
      controller.openDocument(
        `doc-incomplete-close-${String(waitMs)}`,
        0,
        true,
      );

      const view = render(
        <ReaderSurface
          documentKey={`doc-incomplete-close-${String(waitMs)}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress, meta) => {
            controller.handleUserScroll(progress, meta?.direction, meta);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, serifHeight);
        let cursorY = 0;
        for (let i = 0; i < projection.blocks.length; i += 1) {
          const block = projection.blocks[i];
          if (block === undefined) continue;
          const height = i >= 10 && i < 38 ? 360 : 44;
          triggerMockViewLayout(`reader-block-${block.id}`, {
            y: cursorY,
            height,
          });
          cursorY += height;
        }
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 160,
          contentHeight: serifHeight,
          viewportHeight: 600,
          width: 375,
        });
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 480));
      });
      expect(committed).toHaveLength(1);
      const baselineSaved = committed[0];

      view.rerender(
        <ReaderSurface
          documentKey={`doc-incomplete-close-${String(waitMs)}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress, meta) => {
            controller.handleUserScroll(progress, meta?.direction, meta);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewContentSize(375, monoHeight);
        triggerMockViewLayout(`reader-block-${block12.id}`, {
          y: 1160,
          height: 420,
        });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 800,
          contentHeight: monoHeight,
          viewportHeight: 600,
          width: 375,
        });
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      });

      controller.flushPending();
      view.unmount();

      expect(committed).toHaveLength(1);
      expect(committed[0]).toBe(baselineSaved);
      controller.cancelPending();
    }
  });

  test("[criterion:READ-7] never persists stale old-epoch blocks on close when cancelling height changes hide inside a boundary-consistent run", async () => {
    setTestPlatformOs("ios");
    const leadingShortParagraphs = Array.from(
      { length: 10 },
      (_, idx) => `Leading short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const trailingShortParagraphs = Array.from(
      { length: 140 },
      (_, idx) => `Trailing short note ${String(idx + 1)}.`,
    );
    const projection = projectMarkdownToReaderText(
      [
        ...leadingShortParagraphs,
        ...longParagraphs,
        ...trailingShortParagraphs,
      ].join("\n\n"),
    );
    const block19 = projection.blocks[19];
    const block20 = projection.blocks[20];
    if (block19 === undefined || block20 === undefined) {
      throw new Error("Expected blocks 19 and 20");
    }
    const block19StartProgress =
      Math.round(
        (block19.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const block20StartProgress =
      Math.round(
        (block20.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const { createDocumentBoundProgressController } =
      await import("../lib/reader-anchors");
    const serifHeight = 10 * 44 + 28 * 360 + 140 * 44;
    const monoHeight = serifHeight + 60;

    for (const waitMs of [80, 650] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      const committed: number[] = [];
      const controller = createDocumentBoundProgressController({
        delayMs: 450,
        onCommit: ({ progress, resolve }) => {
          committed.push(progress);
          resolve();
        },
      });
      controller.openDocument(
        `doc-r13-cancel-close-${String(waitMs)}`,
        0,
        true,
      );

      const view = render(
        <ReaderSurface
          documentKey={`doc-r13-cancel-close-${String(waitMs)}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress, meta) => {
            controller.handleUserScroll(progress, meta?.direction, meta);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, serifHeight);
        let cursorY = 0;
        for (let i = 0; i < projection.blocks.length; i += 1) {
          const block = projection.blocks[i];
          if (block === undefined) continue;
          const height = i >= 10 && i < 38 ? 360 : 44;
          triggerMockViewLayout(`reader-block-${block.id}`, {
            y: cursorY,
            height,
          });
          cursorY += height;
        }
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 160,
          contentHeight: serifHeight,
          viewportHeight: 600,
          width: 375,
        });
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 480));
      });
      expect(committed).toHaveLength(1);
      const baselineSaved = committed[0];

      view.rerender(
        <ReaderSurface
          documentKey={`doc-r13-cancel-close-${String(waitMs)}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress, meta) => {
            controller.handleUserScroll(progress, meta?.direction, meta);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewContentSize(375, monoHeight);
        let cursorY = 10 * 44 + 28 * 360;
        for (let i = 38; i < projection.blocks.length; i += 1) {
          const block = projection.blocks[i];
          if (block === undefined) continue;
          const height = i === 38 ? 104 : 44;
          triggerMockViewLayout(`reader-block-${block.id}`, {
            y: cursorY,
            height,
          });
          cursorY += height;
        }
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 5480,
          contentHeight: monoHeight,
          viewportHeight: 600,
          width: 375,
        });
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      });

      controller.flushPending();
      view.unmount();

      expect(committed).toHaveLength(1);
      expect(committed[0]).toBe(baselineSaved);
      controller.cancelPending();
    }

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const nativeMonoLayouts = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let nativeY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height =
        i >= 10 && i <= 23
          ? 540
          : i >= 24 && i <= 37
            ? 180
            : i === 38
              ? 104
              : 44;
      nativeMonoLayouts.set(`reader-block-${block.id}`, {
        y: nativeY,
        height,
      });
      nativeY += height;
    }
    setMockMeasureLayoutResolver(
      (testID) => nativeMonoLayouts.get(testID) ?? null,
    );
    const nativeCommitted: number[] = [];
    const nativeController = createDocumentBoundProgressController({
      delayMs: 450,
      onCommit: ({ progress, resolve }) => {
        nativeCommitted.push(progress);
        resolve();
      },
    });
    nativeController.openDocument("doc-r13-cancel-native", 0, true);
    const nativeView = render(
      <ReaderSurface
        documentKey="doc-r13-cancel-native:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          nativeController.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 480));
    });
    nativeView.rerender(
      <ReaderSurface
        documentKey="doc-r13-cancel-native:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          nativeController.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(375, monoHeight);
      let cursorY = 10 * 44 + 28 * 360;
      for (let i = 38; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i === 38 ? 104 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 5480,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    nativeController.flushPending();
    nativeView.unmount();
    expect(nativeCommitted).toHaveLength(2);
    const savedNative = nativeCommitted[1] ?? 0;
    expect(savedNative).toBeGreaterThanOrEqual(block19StartProgress);
    expect(savedNative).toBeLessThan(block20StartProgress);
    nativeController.cancelPending();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const b12Committed: number[] = [];
    const b12Controller = createDocumentBoundProgressController({
      delayMs: 450,
      onCommit: ({ progress, resolve }) => {
        b12Committed.push(progress);
        resolve();
      },
    });
    b12Controller.openDocument("doc-r13-b12-downstream-close", 0, true);
    const b12View = render(
      <ReaderSurface
        documentKey="doc-r13-b12-downstream-close:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          b12Controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, serifHeight);
      let cursorY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i >= 10 && i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 160,
        contentHeight: serifHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 480));
    });
    expect(b12Committed).toHaveLength(1);
    const b12Baseline = b12Committed[0];
    b12View.rerender(
      <ReaderSurface
        documentKey="doc-r13-b12-downstream-close:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(progress, meta) => {
          b12Controller.handleUserScroll(progress, meta?.direction, meta);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewContentSize(375, monoHeight);
      let cursorY = 1160;
      for (let i = 12; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i === 12 ? 420 : i < 38 ? 360 : 44;
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height,
        });
        cursorY += height;
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 800,
        contentHeight: monoHeight,
        viewportHeight: 600,
        width: 375,
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 650));
    });
    b12Controller.flushPending();
    b12View.unmount();
    expect(b12Committed).toHaveLength(1);
    expect(b12Committed[0]).toBe(b12Baseline);
    b12Controller.cancelPending();
  });

  test("[criterion:READ-2] [criterion:READ-7] settles a pending legacy Return jump from the post-reflow displayed position after font size changes", () => {
    setTestPlatformOs("ios");
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} ` +
        "legacy scroll bookmark reflow parity ".padEnd(37, "x"),
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const block20 = projection.blocks[20];
    const block26 = projection.blocks[26];
    const block27 = projection.blocks[27];
    if (
      block0 === undefined ||
      block2 === undefined ||
      block20 === undefined ||
      block26 === undefined ||
      block27 === undefined
    ) {
      throw new Error("Expected blocks 0, 2, 20, 26, and 27");
    }
    const block26StartProgress =
      Math.round(
        (block26.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const block27StartProgress =
      Math.round(
        (block27.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    for (const order of ["contentSizeFirst", "blocksFirst"] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      const jumpSettled: {
        readonly requestId: number;
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];
      const initialSettled: {
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];

      const view = render(
        <ReaderSurface
          documentKey={`doc-legacy-return-reflow-${order}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            jumpSettled.push(payload);
          }}
          onInitialProgressSettled={(payload) => {
            initialSettled.push(payload);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, 2400);
        triggerMockViewLayout(`reader-block-${block0.id}`, {
          y: 0,
          height: 40,
        });
        triggerMockViewLayout(`reader-block-${block2.id}`, {
          y: 80,
          height: 40,
        });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 80,
          contentHeight: 2400,
          viewportHeight: 600,
          width: 375,
        });
      });

      view.rerender(
        <ReaderSurface
          documentKey={`doc-legacy-return-reflow-${order}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{
            offset: 0,
            progress: 0.5,
            progressUnit: "scroll",
            requestId: 1,
          }}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            jumpSettled.push(payload);
          }}
          onInitialProgressSettled={(payload) => {
            initialSettled.push(payload);
          }}
        />,
      );

      expect(getRecordedScrollCalls().at(-1)?.y).toBe(900);
      expect(jumpSettled).toHaveLength(0);

      view.rerender(
        <ReaderSurface
          documentKey={`doc-legacy-return-reflow-${order}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{
            offset: 0,
            progress: 0.5,
            progressUnit: "scroll",
            requestId: 1,
          }}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 22 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            jumpSettled.push(payload);
          }}
          onInitialProgressSettled={(payload) => {
            initialSettled.push(payload);
          }}
        />,
      );

      act(() => {
        if (order === "contentSizeFirst") {
          triggerMockScrollViewContentSize(375, 4800);
        }
        let cursorY = 0;
        for (const block of projection.blocks) {
          triggerMockViewLayout(`reader-block-${block.id}`, {
            y: cursorY,
            height: 80,
          });
          cursorY += 80;
        }
        if (order === "blocksFirst") {
          triggerMockScrollViewContentSize(375, 4800);
        }
      });

      expect(getRecordedScrollCalls().at(-1)?.y).toBe(2100);
      expect(jumpSettled).toHaveLength(1);
      const settledProgress = jumpSettled[0]?.progress ?? 0;
      expect(settledProgress).toBeGreaterThanOrEqual(block26StartProgress);
      expect(settledProgress).toBeLessThan(block27StartProgress);
      expect(initialSettled).toHaveLength(0);
      view.unmount();
    }

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const baselineSettled: {
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    const noJumpView = render(
      <ReaderSurface
        documentKey="doc-legacy-baseline-blocks-before-contentsize:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onInitialProgressSettled={(payload) => {
          baselineSettled.push(payload);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2400);
      triggerMockViewLayout(`reader-block-${block0.id}`, { y: 0, height: 40 });
      triggerMockViewLayout(`reader-block-${block2.id}`, { y: 80, height: 40 });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 80,
        contentHeight: 2400,
        viewportHeight: 600,
        width: 375,
      });
    });
    noJumpView.rerender(
      <ReaderSurface
        documentKey="doc-legacy-baseline-blocks-before-contentsize:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 22 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onInitialProgressSettled={(payload) => {
          baselineSettled.push(payload);
        }}
      />,
    );
    act(() => {
      let cursorY = 0;
      for (const block of projection.blocks) {
        triggerMockViewLayout(`reader-block-${block.id}`, {
          y: cursorY,
          height: 80,
        });
        cursorY += 80;
      }
      expect(baselineSettled).toHaveLength(0);
      triggerMockScrollViewContentSize(375, 4800);
    });
    expect(baselineSettled).toHaveLength(1);
    const rebased = baselineSettled[0]?.progress ?? 0;
    expect(rebased).toBeGreaterThanOrEqual(block26StartProgress);
    expect(rebased).toBeLessThan(block27StartProgress);
    noJumpView.unmount();
  });

  test("[criterion:READ-2] [criterion:READ-7] confirms unchanged content height after font-family reflow so legacy Return jumps and baselines settle without onContentSizeChange", async () => {
    setTestPlatformOs("ios");
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} ` +
        "unchanged content height font family ".padEnd(37, "z"),
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const block22 = projection.blocks[22];
    const block23 = projection.blocks[23];
    const block25 = projection.blocks[25];
    const block26 = projection.blocks[26];
    if (
      block0 === undefined ||
      block2 === undefined ||
      block22 === undefined ||
      block23 === undefined ||
      block25 === undefined ||
      block26 === undefined
    ) {
      throw new Error("Expected blocks 0, 2, 22, 23, 25, and 26");
    }
    const block22StartProgress =
      Math.round(
        (block22.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const block23StartProgress =
      Math.round(
        (block23.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const block25StartProgress =
      Math.round(
        (block25.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const block26StartProgress =
      Math.round(
        (block26.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    for (const mode of [
      "returnFramesDelivered",
      "noReturnFramesDelivered",
      "returnMeasureLayoutOnly",
      "noReturnMeasureLayoutOnly",
    ] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      const monoNativeLayouts = new Map<
        string,
        { readonly y: number; readonly height: number }
      >();
      let nativeY = 0;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        const height = i === 5 ? 56 : i === 6 ? 24 : 40;
        monoNativeLayouts.set(`reader-block-${block.id}`, {
          y: nativeY,
          height,
        });
        nativeY += height;
      }
      if (
        mode === "returnMeasureLayoutOnly" ||
        mode === "noReturnMeasureLayoutOnly"
      ) {
        setMockMeasureLayoutResolver(
          (testID) => monoNativeLayouts.get(testID) ?? null,
        );
      }

      const jumpSettled: {
        readonly requestId: number;
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];
      const initialSettled: {
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];
      const scrollEvents: number[] = [];

      const view = render(
        <ReaderSurface
          documentKey={`doc-legacy-unchanged-height-${mode}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress) => {
            scrollEvents.push(progress);
          }}
          onScrollJumpSettled={(payload) => {
            jumpSettled.push(payload);
          }}
          onInitialProgressSettled={(payload) => {
            initialSettled.push(payload);
          }}
        />,
      );

      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, 2400);
        triggerMockViewLayout(`reader-block-${block0.id}`, {
          y: 0,
          height: 40,
        });
        triggerMockViewLayout(`reader-block-${block2.id}`, {
          y: 80,
          height: 40,
        });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 80,
          contentHeight: 2400,
          viewportHeight: 600,
          width: 375,
        });
      });

      const scrollRequest =
        mode === "noReturnFramesDelivered" ||
        mode === "noReturnMeasureLayoutOnly"
          ? null
          : {
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll" as const,
              requestId: 1,
            };

      if (scrollRequest !== null) {
        view.rerender(
          <ReaderSurface
            documentKey={`doc-legacy-unchanged-height-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={scrollRequest}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={(progress) => {
              scrollEvents.push(progress);
            }}
            onScrollJumpSettled={(payload) => {
              jumpSettled.push(payload);
            }}
            onInitialProgressSettled={(payload) => {
              initialSettled.push(payload);
            }}
          />,
        );
      }

      view.rerender(
        <ReaderSurface
          documentKey={`doc-legacy-unchanged-height-${mode}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={scrollRequest}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={(progress) => {
            scrollEvents.push(progress);
          }}
          onScrollJumpSettled={(payload) => {
            jumpSettled.push(payload);
          }}
          onInitialProgressSettled={(payload) => {
            initialSettled.push(payload);
          }}
        />,
      );

      if (
        mode !== "returnMeasureLayoutOnly" &&
        mode !== "noReturnMeasureLayoutOnly"
      ) {
        act(() => {
          let cursorY = 0;
          for (let i = 0; i < 12; i += 1) {
            const block = projection.blocks[i];
            if (block === undefined) continue;
            const height = i === 5 ? 56 : i === 6 ? 24 : 40;
            triggerMockViewLayout(`reader-block-${block.id}`, {
              y: cursorY,
              height,
            });
            cursorY += height;
          }
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 80));
        });
        act(() => {
          let cursorY = 12 * 40;
          for (let i = 12; i < projection.blocks.length; i += 1) {
            const block = projection.blocks[i];
            if (block === undefined) continue;
            triggerMockViewLayout(`reader-block-${block.id}`, {
              y: cursorY,
              height: 40,
            });
            cursorY += 40;
          }
        });
      }

      const settledValue =
        mode === "noReturnFramesDelivered" ||
        mode === "noReturnMeasureLayoutOnly"
          ? initialSettled.at(-1)?.progress
          : jumpSettled.at(-1)?.progress;
      expect(settledValue).toBeDefined();
      expect(settledValue ?? 0).toBeGreaterThanOrEqual(block22StartProgress);
      expect(settledValue ?? 1).toBeLessThan(block23StartProgress);

      act(() => {
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 840,
          contentHeight: 2400,
          viewportHeight: 600,
          width: 375,
        });
        triggerMockScrollViewScroll({
          y: 1000,
          contentHeight: 2400,
          viewportHeight: 600,
          width: 375,
        });
      });

      const lastScroll = scrollEvents.at(-1) ?? 0;
      expect(lastScroll).toBeGreaterThanOrEqual(block25StartProgress);
      expect(lastScroll).toBeLessThan(block26StartProgress);
      view.unmount();
    }
  });

  test("[criterion:READ-2] settles fallback UTF-16 Return and offset jumps at the exact block after an unchanged font-family switch", async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block22 = projection.blocks[22];
    if (block22 === undefined) {
      throw new Error("Expected block 22");
    }
    const block22StartProgress =
      Math.round(
        (block22.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    for (const fixture of [
      {
        name: "flat40",
        paddingTop: 0,
        paddingBottom: 0,
        gap: 0,
        blockHeight: 40,
      },
      {
        name: "paddedGap12",
        paddingTop: 16,
        paddingBottom: 120,
        gap: 12,
        blockHeight: 28,
      },
    ] as const) {
      const blockFrames = new Map<
        string,
        { readonly y: number; readonly height: number }
      >();
      let cursorY = fixture.paddingTop;
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        blockFrames.set(`reader-block-${block.id}`, {
          y: cursorY,
          height: fixture.blockHeight,
        });
        cursorY += fixture.blockHeight;
        if (i + 1 < projection.blocks.length) {
          cursorY += fixture.gap;
        }
      }
      const contentHeight = cursorY + fixture.paddingBottom;

      const runControl = (): {
        readonly rebasedProgress: number;
        readonly controlReturnY: number;
      } => {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const initialSettled: {
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r16-control-${fixture.name}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onInitialProgressSettled={(payload) => {
              initialSettled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, contentHeight);
          for (const [testID, frame] of blockFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight,
            viewportHeight: 600,
            width: 375,
          });
        });
        const rebasedProgress = initialSettled.at(-1)?.progress ?? 0;
        expect(rebasedProgress).toBeGreaterThan(0);
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r16-control-${fixture.name}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: rebasedProgress,
              progressUnit: "utf16",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
          />,
        );
        const controlReturnY = getRecordedScrollCalls().at(-1)?.y ?? -1;
        view.unmount();
        return { rebasedProgress, controlReturnY };
      };

      const { rebasedProgress, controlReturnY } = runControl();

      for (const mode of [
        "measureLayout",
        "noMeasureAfterSettle",
        "noMeasureImmediate",
      ] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const measuredIds: string[] = [];
        if (mode === "measureLayout") {
          setMockMeasureLayoutResolver((testID) => {
            measuredIds.push(testID);
            return blockFrames.get(testID) ?? null;
          });
        }
        const jumpSettled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r16-${fixture.name}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              jumpSettled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, contentHeight);
          for (const [testID, frame] of blockFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={`doc-r16-${fixture.name}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              jumpSettled.push(payload);
            }}
          />,
        );

        if (mode === "noMeasureAfterSettle") {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
          });
        }

        const callsBeforeReturn = getRecordedScrollCalls().length;
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r16-${fixture.name}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: rebasedProgress,
              progressUnit: "utf16",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              jumpSettled.push(payload);
            }}
          />,
        );

        if (mode === "noMeasureImmediate") {
          expect(jumpSettled).toHaveLength(0);
          expect(getRecordedScrollCalls().slice(callsBeforeReturn)).toEqual([]);
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
          });
        }

        const returnCalls = getRecordedScrollCalls().slice(callsBeforeReturn);
        expect(returnCalls).toHaveLength(1);
        expect(returnCalls[0]?.y).toBeCloseTo(controlReturnY, 1);
        expect(jumpSettled).toEqual([
          {
            requestId: 1,
            progress: rebasedProgress,
            scrollable: true,
          },
        ]);
        if (mode === "measureLayout") {
          expect(measuredIds.length).toBeGreaterThan(0);
        }

        if (fixture.name === "flat40") {
          const callsBeforeOffsetJump = getRecordedScrollCalls().length;
          const settledBeforeOffsetJump = jumpSettled.length;
          const offsetFontFamily =
            mode === "noMeasureImmediate" ? "sans" : "mono";
          view.rerender(
            <ReaderSurface
              documentKey={`doc-r16-${fixture.name}-${mode}:snap-1`}
              plainText={projection.plainText}
              blocks={projection.blocks}
              highlights={[]}
              matches={[]}
              scrollRequest={{
                offset: block22.startOffset,
                requestId: 2,
              }}
              initialProgress={0.5}
              initialProgressUnit="scroll"
              preferences={{
                ...DEFAULT_READER_PREFERENCES,
                fontFamily: offsetFontFamily,
              }}
              palette={GEIST_MOBILE_PALETTES.light}
              onSelectionChange={() => {}}
              onHighlightAction={() => {}}
              onScrollProgress={() => {}}
              onScrollJumpSettled={(payload) => {
                jumpSettled.push(payload);
              }}
            />,
          );
          if (mode === "noMeasureImmediate") {
            expect(jumpSettled.length).toBe(settledBeforeOffsetJump);
            expect(
              getRecordedScrollCalls().slice(callsBeforeOffsetJump),
            ).toEqual([]);
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 60));
            });
          }
          const offsetCalls = getRecordedScrollCalls().slice(
            callsBeforeOffsetJump,
          );
          expect(offsetCalls).toHaveLength(1);
          expect(offsetCalls[0]?.y).toBeCloseTo(880, 1);
          expect(jumpSettled.at(-1)).toEqual({
            requestId: 2,
            progress: block22StartProgress,
            scrollable: true,
          });
        }

        view.unmount();
      }
    }

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const fontSizeMeasureCalls: string[] = [];
    const oldFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    const newFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      oldFrames.set(`reader-block-${block.id}`, { y: i * 40, height: 40 });
      newFrames.set(`reader-block-${block.id}`, { y: i * 80, height: 80 });
    }
    let activeNativeFrames = oldFrames;
    setMockMeasureLayoutResolver((testID) => {
      fontSizeMeasureCalls.push(testID);
      return activeNativeFrames.get(testID) ?? null;
    });
    const relayoutSettled: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    const relayoutView = render(
      <ReaderSurface
        documentKey="doc-r16-fontsize-negative-control:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          relayoutSettled.push(payload);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2400);
      for (const [testID, frame] of oldFrames) {
        triggerMockViewLayout(testID, frame);
      }
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 80,
        contentHeight: 2400,
        viewportHeight: 600,
        width: 375,
      });
    });
    fontSizeMeasureCalls.length = 0;
    const callsBeforeRelayoutJump = getRecordedScrollCalls().length;
    relayoutView.rerender(
      <ReaderSurface
        documentKey="doc-r16-fontsize-negative-control:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: block22StartProgress,
          progressUnit: "utf16",
          requestId: 3,
        }}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 22 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          relayoutSettled.push(payload);
        }}
      />,
    );
    expect(fontSizeMeasureCalls).toEqual([]);
    expect(relayoutSettled).toEqual([]);
    expect(getRecordedScrollCalls().slice(callsBeforeRelayoutJump)).toEqual([]);

    activeNativeFrames = newFrames;
    act(() => {
      triggerMockScrollViewContentSize(375, 4800);
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(22 * 80, 1);
    expect(relayoutSettled).toEqual([
      {
        requestId: 3,
        progress: block22StartProgress,
        scrollable: true,
      },
    ]);

    const block55 = projection.blocks[55];
    if (block55 === undefined) {
      throw new Error("Expected block 55");
    }
    const block55Progress =
      Math.round(
        (block55.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const callsBeforeBottomGrow = getRecordedScrollCalls().length;
    setMockMeasureLayoutResolver(null);
    relayoutView.rerender(
      <ReaderSurface
        documentKey="doc-r16-fontsize-negative-control:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: block55Progress,
          progressUnit: "utf16",
          requestId: 4,
        }}
        initialProgress={0}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 26 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          relayoutSettled.push(payload);
        }}
      />,
    );
    act(() => {
      triggerMockViewLayout(`reader-block-${block55.id}`, {
        y: 55 * 100,
        height: 100,
      });
    });
    expect(getRecordedScrollCalls().slice(callsBeforeBottomGrow)).toEqual([]);
    expect(relayoutSettled).toHaveLength(1);
    const block59 = projection.blocks[59];
    if (block59 === undefined) {
      throw new Error("Expected block 59");
    }
    act(() => {
      triggerMockScrollViewContentSize(375, 6000);
      triggerMockViewLayout(`reader-block-${block59.id}`, {
        y: 59 * 100,
        height: 100,
      });
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(5400, 1);
    expect(relayoutSettled).toHaveLength(2);
    expect(relayoutSettled[1]).toEqual({
      requestId: 4,
      progress: 1,
      scrollable: true,
    });
    relayoutView.unmount();
  });

  test("[criterion:READ-2] rejects stale inner-view heights that contradict current-epoch frames on pending fallback jumps", async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block55 = projection.blocks[55];
    if (block55 === undefined) {
      throw new Error("Expected block 55");
    }
    const block55Progress =
      Math.round(
        (block55.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    for (const jumpKind of ["return", "offset"] as const) {
      for (const staleMode of [
        "syncStaleInner",
        "delayedStaleInner",
      ] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const oldFrames = new Map<
          string,
          { readonly y: number; readonly height: number }
        >();
        const newFrames = new Map<
          string,
          { readonly y: number; readonly height: number }
        >();
        for (let i = 0; i < projection.blocks.length; i += 1) {
          const block = projection.blocks[i];
          if (block === undefined) continue;
          oldFrames.set(`reader-block-${block.id}`, { y: i * 40, height: 40 });
          newFrames.set(`reader-block-${block.id}`, { y: i * 80, height: 80 });
        }
        let nativeFrames = oldFrames;
        const pendingInnerCallbacks: ((
          x: number,
          y: number,
          width: number,
          height: number,
          pageX: number,
          pageY: number,
        ) => void)[] = [];
        setMockMeasureLayoutResolver(
          (testID) => nativeFrames.get(testID) ?? null,
        );
        setMockInnerViewMeasureResolver((cb) => {
          if (staleMode === "syncStaleInner") {
            cb(0, 0, 375, 2400, 0, 0);
          } else {
            pendingInnerCallbacks.push(cb);
          }
        });
        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r17-stale-inner-${jumpKind}-${staleMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          for (const [testID, frame] of oldFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        const callsBeforeGrow = getRecordedScrollCalls().length;
        const scrollRequest =
          jumpKind === "return"
            ? {
                offset: 0,
                progress: block55Progress,
                progressUnit: "utf16" as const,
                requestId: 1,
              }
            : {
                offset: block55.startOffset,
                requestId: 1,
              };
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r17-stale-inner-${jumpKind}-${staleMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={scrollRequest}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 22 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        if (staleMode === "delayedStaleInner") {
          act(() => {
            triggerMockViewLayout(`reader-block-${block55.id}`, {
              y: 2201,
              height: 40,
            });
          });
          expect(pendingInnerCallbacks.length).toBeGreaterThanOrEqual(1);
          expect(settled).toEqual([]);
          nativeFrames = newFrames;
          act(() => {
            triggerMockViewLayout(`reader-block-${block55.id}`, {
              y: 4400,
              height: 80,
            });
            for (const cb of pendingInnerCallbacks.splice(0)) {
              cb(0, 0, 375, 2400, 0, 0);
            }
          });
        } else {
          nativeFrames = newFrames;
          act(() => {
            triggerMockViewLayout(`reader-block-${block55.id}`, {
              y: 4400,
              height: 80,
            });
          });
        }

        expect(getRecordedScrollCalls().slice(callsBeforeGrow)).toEqual([]);
        expect(settled).toEqual([]);

        act(() => {
          triggerMockScrollViewContentSize(375, 4800);
          for (const [testID, frame] of newFrames) {
            triggerMockViewLayout(testID, frame);
          }
        });

        const growCalls = getRecordedScrollCalls().slice(callsBeforeGrow);
        expect(growCalls).toHaveLength(1);
        expect(growCalls[0]?.y).toBeCloseTo(4200, 1);
        expect(settled).toHaveLength(1);
        expect(settled[0]?.requestId).toBe(1);
        expect(settled[0]?.scrollable).toBe(true);
        view.unmount();
      }
    }
  });

  test("[criterion:READ-2] confirms content height before settling clamped jumps after font-family growth below the target", async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block50 = projection.blocks[50];
    if (block50 === undefined) {
      throw new Error("Expected block 50");
    }
    const block50Progress =
      Math.round(
        (block50.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    for (const jumpKind of ["return", "offset"] as const) {
      for (const mode of [
        "noMeasure",
        "noMeasureAfterSettle",
        "measureLayoutOnly",
        "innerMeasureStale",
        "innerMeasureFresh",
      ] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const oldFrames = new Map<
          string,
          { readonly y: number; readonly height: number }
        >();
        const grownFrames = new Map<
          string,
          { readonly y: number; readonly height: number }
        >();
        let grownY = 0;
        for (let i = 0; i < projection.blocks.length; i += 1) {
          const block = projection.blocks[i];
          if (block === undefined) continue;
          oldFrames.set(`reader-block-${block.id}`, { y: i * 40, height: 40 });
          const nextHeight = i <= 50 ? 40 : 100;
          grownFrames.set(`reader-block-${block.id}`, {
            y: grownY,
            height: nextHeight,
          });
          grownY += nextHeight;
        }
        expect(grownY).toBe(2940);

        if (
          mode === "measureLayoutOnly" ||
          mode === "innerMeasureStale" ||
          mode === "innerMeasureFresh"
        ) {
          setMockMeasureLayoutResolver(
            (testID) => grownFrames.get(testID) ?? null,
          );
        }
        if (mode === "innerMeasureStale") {
          setMockInnerViewMeasureResolver((cb) => {
            cb(0, 0, 375, 2400, 0, 0);
          });
        } else if (mode === "innerMeasureFresh") {
          setMockInnerViewMeasureResolver((cb) => {
            cb(0, 0, 375, 2940, 0, 0);
          });
        }

        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r17-below-target-${jumpKind}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          for (const [testID, frame] of oldFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={`doc-r17-below-target-${jumpKind}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        if (mode === "noMeasureAfterSettle") {
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
          });
        }

        const callsBeforeJump = getRecordedScrollCalls().length;
        const scrollRequest =
          jumpKind === "return"
            ? {
                offset: 0,
                progress: block50Progress,
                progressUnit: "utf16" as const,
                requestId: 1,
              }
            : {
                offset: block50.startOffset,
                requestId: 1,
              };
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r17-below-target-${jumpKind}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={scrollRequest}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        if (mode !== "innerMeasureFresh") {
          expect(getRecordedScrollCalls().slice(callsBeforeJump)).toEqual([]);
          expect(settled).toEqual([]);
          act(() => {
            for (let i = 51; i < projection.blocks.length; i += 1) {
              const block = projection.blocks[i];
              if (block === undefined) continue;
              const frame = grownFrames.get(`reader-block-${block.id}`);
              if (frame !== undefined) {
                triggerMockViewLayout(`reader-block-${block.id}`, frame);
              }
            }
            triggerMockScrollViewContentSize(375, 2940);
          });
          if (mode === "noMeasure" || mode === "noMeasureAfterSettle") {
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 60));
            });
          }
        }

        const jumpCalls = getRecordedScrollCalls().slice(callsBeforeJump);
        expect(jumpCalls).toHaveLength(1);
        expect(jumpCalls[0]?.y).toBeCloseTo(2000, 1);
        expect(settled).toEqual([
          {
            requestId: 1,
            progress: block50Progress,
            scrollable: true,
          },
        ]);
        view.unmount();
      }
    }
  });

  test("[criterion:READ-2] waits for tail block measurement before accepting inner-view height on clamped font-family jumps", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block50 = projection.blocks[50];
    const lastBlock = projection.blocks[59];
    if (block50 === undefined || lastBlock === undefined) {
      throw new Error("Expected blocks 50 and 59");
    }
    const block50Progress =
      Math.round(
        (block50.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const oldFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    const grownFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let grownY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      oldFrames.set(`reader-block-${block.id}`, { y: i * 40, height: 40 });
      const nextHeight = i <= 50 ? 40 : 100;
      grownFrames.set(`reader-block-${block.id}`, {
        y: grownY,
        height: nextHeight,
      });
      grownY += nextHeight;
    }

    for (const jumpKind of ["return", "offset"] as const) {
      for (const tailMode of ["pendingAsyncTail", "failedTail"] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const lastTestId = `reader-block-${lastBlock.id}`;
        const heldTailCallbacks: (() => void)[] = [];
        let innerMeasureCount = 0;
        setMockMeasureLayoutResolver((testID) => {
          if (tailMode === "failedTail" && testID === lastTestId) {
            return null;
          }
          return grownFrames.get(testID) ?? null;
        });
        if (tailMode === "pendingAsyncTail") {
          setMockAsyncMeasureLayoutHandler((testID, onSuccess) => {
            if (testID !== lastTestId) {
              return false;
            }
            const frame = grownFrames.get(testID);
            if (frame === undefined) {
              return false;
            }
            heldTailCallbacks.push(() => {
              onSuccess(0, frame.y, 375, frame.height);
            });
            return true;
          });
        }
        setMockInnerViewMeasureResolver((cb) => {
          innerMeasureCount += 1;
          cb(0, 0, 375, 2400, 0, 0);
        });

        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r18-pending-tail-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          for (const [testID, frame] of oldFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={`doc-r18-pending-tail-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        const callsBeforeJump = getRecordedScrollCalls().length;
        const scrollRequest =
          jumpKind === "return"
            ? {
                offset: 0,
                progress: block50Progress,
                progressUnit: "utf16" as const,
                requestId: 1,
              }
            : {
                offset: block50.startOffset,
                requestId: 1,
              };
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r18-pending-tail-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={scrollRequest}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        expect(innerMeasureCount).toBe(0);
        expect(getRecordedScrollCalls().slice(callsBeforeJump)).toEqual([]);
        expect(settled).toEqual([]);

        if (tailMode === "pendingAsyncTail") {
          expect(heldTailCallbacks).toHaveLength(1);
          act(() => {
            for (const flush of heldTailCallbacks.splice(0)) {
              flush();
            }
          });
          expect(getRecordedScrollCalls().slice(callsBeforeJump)).toEqual([]);
          expect(settled).toEqual([]);
        }

        act(() => {
          triggerMockScrollViewContentSize(375, 2940);
          for (const [testID, frame] of grownFrames) {
            triggerMockViewLayout(testID, frame);
          }
        });

        const jumpCalls = getRecordedScrollCalls().slice(callsBeforeJump);
        expect(jumpCalls).toHaveLength(1);
        expect(jumpCalls[0]?.y).toBeCloseTo(2000, 1);
        expect(settled).toEqual([
          {
            requestId: 1,
            progress: block50Progress,
            scrollable: true,
          },
        ]);
        view.unmount();
      }
    }
  });

  test("[criterion:READ-2] rejects stale oversized inner-view and content-size heights after reflow shrinkage", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    if (block0 === undefined || block2 === undefined) {
      throw new Error("Expected blocks 0 and 2");
    }
    const oldFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    const shrunkFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      oldFrames.set(`reader-block-${block.id}`, { y: i * 38, height: 38 });
      shrunkFrames.set(`reader-block-${block.id}`, { y: i * 28, height: 28 });
    }

    for (const returnOrder of ["beforeShrink", "withShrink"] as const) {
      for (const mode of [
        "staleInnerMeasure",
        "staleContentSize",
        "staleContentSizeBeforeTail",
      ] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        let innerHeight = 2400;
        if (mode === "staleInnerMeasure") {
          setMockMeasureLayoutResolver(
            (testID) => shrunkFrames.get(testID) ?? null,
          );
          setMockInnerViewMeasureResolver((cb) => {
            cb(0, 0, 375, innerHeight, 0, 0);
          });
        }

        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r18-shrink-stale-${returnOrder}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          triggerMockViewLayout(`reader-block-${block0.id}`, {
            y: 0,
            height: 38,
          });
          triggerMockViewLayout(`reader-block-${block2.id}`, {
            y: 76,
            height: 38,
          });
          const lastBlock = projection.blocks[59];
          if (lastBlock !== undefined) {
            triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
              y: 59 * 38,
              height: 38,
            });
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 76,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        if (returnOrder === "beforeShrink") {
          view.rerender(
            <ReaderSurface
              documentKey={`doc-r18-shrink-stale-${returnOrder}-${mode}:snap-1`}
              plainText={projection.plainText}
              blocks={projection.blocks}
              highlights={[]}
              matches={[]}
              scrollRequest={{
                offset: 0,
                progress: 0.5,
                progressUnit: "scroll",
                requestId: 1,
              }}
              initialProgress={0.5}
              initialProgressUnit="scroll"
              legacySavedProgress={0.5}
              preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
              palette={GEIST_MOBILE_PALETTES.light}
              onSelectionChange={() => {}}
              onHighlightAction={() => {}}
              onScrollProgress={() => {}}
              onScrollJumpSettled={(payload) => {
                settled.push(payload);
              }}
            />,
          );
          expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);
          expect(settled).toEqual([]);
        }

        const callsBeforeShrink = getRecordedScrollCalls().length;
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r18-shrink-stale-${returnOrder}-${mode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 14 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        if (mode === "staleContentSizeBeforeTail") {
          act(() => {
            triggerMockScrollViewContentSize(375, 2400);
          });
          expect(settled).toEqual([]);
          act(() => {
            for (const [testID, frame] of shrunkFrames) {
              triggerMockViewLayout(testID, frame);
            }
          });
          expect(settled).toEqual([]);
        } else {
          act(() => {
            for (const [testID, frame] of shrunkFrames) {
              triggerMockViewLayout(testID, frame);
            }
            if (mode === "staleContentSize") {
              triggerMockScrollViewContentSize(375, 2400);
            }
          });
          expect(getRecordedScrollCalls().slice(callsBeforeShrink)).toEqual([]);
          expect(settled).toEqual([]);
        }

        innerHeight = 1800;
        act(() => {
          triggerMockScrollViewContentSize(375, 1800);
        });

        expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(600, 1);
        expect(settled).toHaveLength(1);
        expect(settled[0]?.requestId).toBe(1);
        expect(settled[0]?.scrollable).toBe(true);
        view.unmount();
      }
    }
  });

  test("[criterion:READ-2] includes expected tail padding in lower-bound height validation after small reflow growth", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const lastBlock = projection.blocks[59];
    if (
      block0 === undefined ||
      block2 === undefined ||
      lastBlock === undefined
    ) {
      throw new Error("Expected blocks 0, 2, and 59");
    }
    const grownFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      grownFrames.set(`reader-block-${block.id}`, { y: i * 39, height: 39 });
    }

    for (const staleSource of ["innerMeasure", "contentSize"] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      let innerHeight = 2400;
      if (staleSource === "innerMeasure") {
        setMockMeasureLayoutResolver(
          (testID) => grownFrames.get(testID) ?? null,
        );
        setMockInnerViewMeasureResolver((cb) => {
          cb(0, 0, 375, innerHeight, 0, 0);
        });
      }
      const settled: {
        readonly requestId: number;
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];
      const view = render(
        <ReaderSurface
          documentKey={`doc-r19-small-growth-${staleSource}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            settled.push(payload);
          }}
        />,
      );
      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, 2400);
        triggerMockViewLayout(`reader-block-${block0.id}`, {
          y: 0,
          height: 38,
        });
        triggerMockViewLayout(`reader-block-${block2.id}`, {
          y: 76,
          height: 38,
        });
        triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
          y: 59 * 38,
          height: 38,
        });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 76,
          contentHeight: 2400,
          viewportHeight: 600,
          width: 375,
        });
      });

      view.rerender(
        <ReaderSurface
          documentKey={`doc-r19-small-growth-${staleSource}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{
            offset: 0,
            progress: 0.5,
            progressUnit: "scroll",
            requestId: 1,
          }}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            settled.push(payload);
          }}
        />,
      );
      expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);
      expect(settled).toEqual([]);

      const callsBeforeGrow = getRecordedScrollCalls().length;
      view.rerender(
        <ReaderSurface
          documentKey={`doc-r19-small-growth-${staleSource}:snap-1`}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{
            offset: 0,
            progress: 0.5,
            progressUnit: "scroll",
            requestId: 1,
          }}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 18 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            settled.push(payload);
          }}
        />,
      );

      act(() => {
        for (const [testID, frame] of grownFrames) {
          triggerMockViewLayout(testID, frame);
        }
        if (staleSource === "contentSize") {
          triggerMockScrollViewContentSize(375, 2400);
        }
      });

      expect(getRecordedScrollCalls().slice(callsBeforeGrow)).toEqual([]);
      expect(settled).toEqual([]);

      innerHeight = 2460;
      act(() => {
        triggerMockScrollViewContentSize(375, 2460);
      });

      expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(930, 1);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.requestId).toBe(1);
      expect(settled[0]?.scrollable).toBe(true);
      view.unmount();
    }
  });

  test("[criterion:READ-2] requires tail frame confirmation before onContentSizeChange certifies post-reflow height across font changes and multi-step shrinks", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const block50 = projection.blocks[50];
    const lastBlock = projection.blocks[59];
    if (
      block0 === undefined ||
      block2 === undefined ||
      block50 === undefined ||
      lastBlock === undefined
    ) {
      throw new Error("Expected blocks 0, 2, 50, and 59");
    }
    const block50Progress =
      Math.round(
        (block50.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;

    const oldMonoFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    const grownMonoFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    let grownY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      oldMonoFrames.set(`reader-block-${block.id}`, { y: i * 40, height: 40 });
      const nextHeight = i <= 50 ? 40 : 100;
      grownMonoFrames.set(`reader-block-${block.id}`, {
        y: grownY,
        height: nextHeight,
      });
      grownY += nextHeight;
    }

    for (const jumpKind of ["return", "offset"] as const) {
      for (const tailMode of ["pendingAsyncTail", "failedTail"] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const lastTestId = `reader-block-${lastBlock.id}`;
        const heldTailCallbacks: (() => void)[] = [];
        setMockMeasureLayoutResolver((testID) => {
          if (tailMode === "failedTail" && testID === lastTestId) {
            return null;
          }
          return grownMonoFrames.get(testID) ?? null;
        });
        if (tailMode === "pendingAsyncTail") {
          setMockAsyncMeasureLayoutHandler((testID, onSuccess) => {
            if (testID !== lastTestId) {
              return false;
            }
            const frame = grownMonoFrames.get(testID);
            if (frame === undefined) {
              return false;
            }
            heldTailCallbacks.push(() => {
              onSuccess(0, frame.y, 375, frame.height);
            });
            return true;
          });
        }
        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const view = render(
          <ReaderSurface
            documentKey={`doc-r19-mono-stale-size-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "serif" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          for (const [testID, frame] of oldMonoFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 80,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={`doc-r19-mono-stale-size-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        const callsBeforeJump = getRecordedScrollCalls().length;
        const scrollRequest =
          jumpKind === "return"
            ? {
                offset: 0,
                progress: block50Progress,
                progressUnit: "utf16" as const,
                requestId: 1,
              }
            : {
                offset: block50.startOffset,
                requestId: 1,
              };
        view.rerender(
          <ReaderSurface
            documentKey={`doc-r19-mono-stale-size-${jumpKind}-${tailMode}:snap-1`}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={scrollRequest}
            initialProgress={0}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontFamily: "mono" }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        act(() => {
          triggerMockScrollViewContentSize(375, 2400);
        });
        expect(getRecordedScrollCalls().slice(callsBeforeJump)).toEqual([]);
        expect(settled).toEqual([]);

        if (tailMode === "pendingAsyncTail") {
          act(() => {
            for (const flush of heldTailCallbacks.splice(0)) {
              flush();
            }
          });
          expect(getRecordedScrollCalls().slice(callsBeforeJump)).toEqual([]);
          expect(settled).toEqual([]);
        }

        act(() => {
          triggerMockScrollViewContentSize(375, 2940);
          for (const [testID, frame] of grownMonoFrames) {
            triggerMockViewLayout(testID, frame);
          }
        });

        const jumpCalls = getRecordedScrollCalls().slice(callsBeforeJump);
        expect(jumpCalls).toHaveLength(1);
        expect(jumpCalls[0]?.y).toBeCloseTo(2000, 1);
        expect(settled).toEqual([
          {
            requestId: 1,
            progress: block50Progress,
            scrollable: true,
          },
        ]);
        view.unmount();
      }
    }

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const finalShrinkFrames = new Map<
      string,
      { readonly y: number; readonly height: number }
    >();
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      finalShrinkFrames.set(`reader-block-${block.id}`, {
        y: i * 28,
        height: 28,
      });
    }
    const doubleShrinkSettled: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    const doubleShrinkView = render(
      <ReaderSurface
        documentKey="doc-r19-double-shrink:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          doubleShrinkSettled.push(payload);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2400);
      triggerMockViewLayout(`reader-block-${block0.id}`, { y: 0, height: 38 });
      triggerMockViewLayout(`reader-block-${block2.id}`, {
        y: 76,
        height: 38,
      });
      triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
        y: 59 * 38,
        height: 38,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 76,
        contentHeight: 2400,
        viewportHeight: 600,
        width: 375,
      });
    });

    doubleShrinkView.rerender(
      <ReaderSurface
        documentKey="doc-r19-double-shrink:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: 0.5,
          progressUnit: "scroll",
          requestId: 1,
        }}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          doubleShrinkSettled.push(payload);
        }}
      />,
    );
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);

    const callsBeforeDoubleShrink = getRecordedScrollCalls().length;
    doubleShrinkView.rerender(
      <ReaderSurface
        documentKey="doc-r19-double-shrink:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: 0.5,
          progressUnit: "scroll",
          requestId: 1,
        }}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 16 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          doubleShrinkSettled.push(payload);
        }}
      />,
    );
    doubleShrinkView.rerender(
      <ReaderSurface
        documentKey="doc-r19-double-shrink:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: 0.5,
          progressUnit: "scroll",
          requestId: 1,
        }}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 15 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          doubleShrinkSettled.push(payload);
        }}
      />,
    );

    act(() => {
      triggerMockScrollViewContentSize(375, 2100);
      for (const [testID, frame] of finalShrinkFrames) {
        triggerMockViewLayout(testID, frame);
      }
    });
    expect(getRecordedScrollCalls().slice(callsBeforeDoubleShrink)).toEqual([]);
    expect(doubleShrinkSettled).toEqual([]);

    act(() => {
      triggerMockScrollViewContentSize(375, 1800);
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(600, 1);
    expect(doubleShrinkSettled).toHaveLength(1);
    expect(doubleShrinkSettled[0]?.requestId).toBe(1);
    expect(doubleShrinkSettled[0]?.scrollable).toBe(true);
    doubleShrinkView.unmount();
  });

  test("[criterion:READ-2] preserves known tail padding across direction-reversing typography changes and round-trip reflows while allowing padding-only shrinkage", () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const lastBlock = projection.blocks[59];
    if (
      block0 === undefined ||
      block2 === undefined ||
      lastBlock === undefined
    ) {
      throw new Error("Expected blocks 0, 2, and 59");
    }

    const buildUniformFrames = (rowHeight: number) => {
      const frames = new Map<
        string,
        { readonly y: number; readonly height: number }
      >();
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        frames.set(`reader-block-${block.id}`, {
          y: i * rowHeight,
          height: rowHeight,
        });
      }
      return frames;
    };

    const scenarios = [
      {
        name: "grow-then-shrink",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 17,
          fontFamily: "mono" as const,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
          fontFamily: "mono" as const,
        },
        staleHeight: 3000,
        finalRowHeight: 43,
        finalHeight: 2700,
        expectedY: 1050,
        returnsToStartHeight: false,
      },
      {
        name: "shrink-then-grow",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
          fontFamily: "mono" as const,
        },
        staleHeight: 2220,
        finalRowHeight: 36,
        finalHeight: 2280,
        expectedY: 840,
        returnsToStartHeight: false,
      },
      {
        name: "roundtrip-grow-back",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 18,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 17,
        },
        staleHeight: 2700,
        finalRowHeight: 38,
        finalHeight: 2400,
        expectedY: 900,
        returnsToStartHeight: true,
      },
      {
        name: "roundtrip-shrink-back",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 17,
        },
        staleHeight: 2340,
        finalRowHeight: 38,
        finalHeight: 2400,
        expectedY: 900,
        returnsToStartHeight: true,
      },
    ] as const;

    for (const scenario of scenarios) {
      const finalFrames = buildUniformFrames(scenario.finalRowHeight);
      for (const staleDelivery of [
        "sizeBeforeFrames",
        "sizeAfterFrames",
        "delayedInnerMeasure",
      ] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        const pendingInnerCallbacks: ((
          x: number,
          y: number,
          w: number,
          h: number,
          px: number,
          py: number,
        ) => void)[] = [];
        if (staleDelivery === "delayedInnerMeasure") {
          setMockMeasureLayoutResolver(
            (testID) => finalFrames.get(testID) ?? null,
          );
          setMockInnerViewMeasureResolver((cb) => {
            pendingInnerCallbacks.push(cb);
          });
        }
        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const docKey = `doc-r20-${scenario.name}-${staleDelivery}:snap-1`;
        const view = render(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          triggerMockViewLayout(`reader-block-${block0.id}`, {
            y: 0,
            height: 38,
          });
          triggerMockViewLayout(`reader-block-${block2.id}`, {
            y: 76,
            height: 38,
          });
          triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
            y: 59 * 38,
            height: 38,
          });
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 76,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);
        expect(settled).toEqual([]);

        const callsBeforeReflow = getRecordedScrollCalls().length;
        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={scenario.firstPrefs}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={scenario.secondPrefs}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        act(() => {
          if (staleDelivery === "sizeBeforeFrames") {
            triggerMockScrollViewContentSize(375, scenario.staleHeight);
            for (const [testID, frame] of finalFrames) {
              triggerMockViewLayout(testID, frame);
            }
          } else if (staleDelivery === "sizeAfterFrames") {
            for (const [testID, frame] of finalFrames) {
              triggerMockViewLayout(testID, frame);
            }
            triggerMockScrollViewContentSize(375, scenario.staleHeight);
          } else {
            for (const [testID, frame] of finalFrames) {
              triggerMockViewLayout(testID, frame);
            }
            for (const cb of pendingInnerCallbacks.splice(0)) {
              cb(0, 0, 375, scenario.staleHeight, 0, 0);
            }
          }
        });
        if (
          scenario.returnsToStartHeight &&
          staleDelivery !== "delayedInnerMeasure"
        ) {
          expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
            scenario.expectedY,
            1,
          );
          expect(settled).toHaveLength(1);
        } else {
          expect(getRecordedScrollCalls().slice(callsBeforeReflow)).toEqual([]);
          expect(settled).toEqual([]);
        }

        act(() => {
          triggerMockScrollViewContentSize(375, scenario.finalHeight);
        });
        expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
          scenario.expectedY,
          1,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]?.requestId).toBe(1);
        expect(settled[0]?.scrollable).toBe(true);
        view.unmount();
      }
    }

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const intermediateFrames = buildUniformFrames(48);
    const finalFrames = buildUniformFrames(43);
    const bufferedSettled: {
      readonly requestId: number;
      readonly progress: number;
      readonly scrollable: boolean;
    }[] = [];
    const bufferedView = render(
      <ReaderSurface
        documentKey="doc-r20-intermediate-tail-then-final-size:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          bufferedSettled.push(payload);
        }}
      />,
    );
    act(() => {
      triggerMockScrollViewLayout({ width: 375, height: 600 });
      triggerMockScrollViewContentSize(375, 2400);
      triggerMockViewLayout(`reader-block-${block0.id}`, { y: 0, height: 38 });
      triggerMockViewLayout(`reader-block-${block2.id}`, { y: 76, height: 38 });
      triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
        y: 59 * 38,
        height: 38,
      });
      triggerMockScrollViewBeginDrag();
      triggerMockScrollViewScroll({
        y: 76,
        contentHeight: 2400,
        viewportHeight: 600,
        width: 375,
      });
    });
    bufferedView.rerender(
      <ReaderSurface
        documentKey="doc-r20-intermediate-tail-then-final-size:snap-1"
        plainText={projection.plainText}
        blocks={projection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={{
          offset: 0,
          progress: 0.5,
          progressUnit: "scroll",
          requestId: 1,
        }}
        initialProgress={0.5}
        initialProgressUnit="scroll"
        legacySavedProgress={0.5}
        preferences={{
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
          fontFamily: "mono",
        }}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onScrollJumpSettled={(payload) => {
          bufferedSettled.push(payload);
        }}
      />,
    );
    act(() => {
      for (const [testID, frame] of intermediateFrames) {
        triggerMockViewLayout(testID, frame);
      }
      triggerMockScrollViewContentSize(375, 2700);
    });
    expect(bufferedSettled).toEqual([]);
    act(() => {
      for (const [testID, frame] of finalFrames) {
        triggerMockViewLayout(testID, frame);
      }
    });
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(1050, 1);
    expect(bufferedSettled).toHaveLength(1);
    bufferedView.unmount();

    for (const shrinkMode of ["sizeBeforeFrames", "innerMeasure"] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      const unchangedFrames = buildUniformFrames(38);
      if (shrinkMode === "innerMeasure") {
        setMockMeasureLayoutResolver(
          (testID) => unchangedFrames.get(testID) ?? null,
        );
        setMockInnerViewMeasureResolver((cb) => {
          cb(0, 0, 375, 2400, 0, 0);
        });
      }
      const paddingShrinkSettled: {
        readonly requestId: number;
        readonly progress: number;
        readonly scrollable: boolean;
      }[] = [];
      const paddingDocKey = `doc-r20-padding-only-shrink-${shrinkMode}:snap-1`;
      const paddingShrinkView = render(
        <ReaderSurface
          documentKey={paddingDocKey}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            paddingShrinkSettled.push(payload);
          }}
        />,
      );
      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, 2520);
        triggerMockViewLayout(`reader-block-${block0.id}`, {
          y: 0,
          height: 38,
        });
        triggerMockViewLayout(`reader-block-${block2.id}`, {
          y: 76,
          height: 38,
        });
        triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
          y: 59 * 38,
          height: 38,
        });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({
          y: 76,
          contentHeight: 2520,
          viewportHeight: 600,
          width: 375,
        });
      });
      paddingShrinkView.rerender(
        <ReaderSurface
          documentKey={paddingDocKey}
          plainText={projection.plainText}
          blocks={projection.blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{
            offset: 0,
            progress: 0.5,
            progressUnit: "scroll",
            requestId: 1,
          }}
          initialProgress={0.5}
          initialProgressUnit="scroll"
          legacySavedProgress={0.5}
          preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 16 }}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onScrollJumpSettled={(payload) => {
            paddingShrinkSettled.push(payload);
          }}
        />,
      );
      act(() => {
        if (shrinkMode === "sizeBeforeFrames") {
          triggerMockScrollViewContentSize(375, 2400);
          for (const [testID, frame] of unchangedFrames) {
            triggerMockViewLayout(testID, frame);
          }
        } else {
          for (const [testID, frame] of unchangedFrames) {
            triggerMockViewLayout(testID, frame);
          }
        }
      });
      expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);
      expect(paddingShrinkSettled).toHaveLength(1);
      paddingShrinkView.unmount();
    }
  });

  test("[criterion:READ-2] retains earlier matching post-reflow content sizes when a stale size arrives before final frames", async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const block0 = projection.blocks[0];
    const block2 = projection.blocks[2];
    const lastBlock = projection.blocks[59];
    if (
      block0 === undefined ||
      block2 === undefined ||
      lastBlock === undefined
    ) {
      throw new Error("Expected blocks 0, 2, and 59");
    }

    const buildUniformFrames = (rowHeight: number) => {
      const frames = new Map<
        string,
        { readonly y: number; readonly height: number }
      >();
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        frames.set(`reader-block-${block.id}`, {
          y: i * rowHeight,
          height: rowHeight,
        });
      }
      return frames;
    };

    const cases = [
      {
        name: "grow-then-shrink",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 17,
          fontFamily: "mono" as const,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
          fontFamily: "mono" as const,
        },
        finalHeight: 2700,
        staleHeight: 3000,
        finalRowHeight: 43,
        expectedY: 1050,
      },
      {
        name: "shrink-then-grow",
        firstPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
        },
        secondPrefs: {
          ...DEFAULT_READER_PREFERENCES,
          fontSize: 16,
          fontFamily: "mono" as const,
        },
        finalHeight: 2280,
        staleHeight: 2220,
        finalRowHeight: 36,
        expectedY: 840,
      },
    ] as const;

    for (const item of cases) {
      const finalFrames = buildUniformFrames(item.finalRowHeight);
      for (const withNativeMeasure of [false, true] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        let framesReady = false;
        if (withNativeMeasure) {
          setMockMeasureLayoutResolver((testID) =>
            framesReady ? (finalFrames.get(testID) ?? null) : null,
          );
          setMockInnerViewMeasureResolver((cb) => {
            cb(0, 0, 375, item.staleHeight, 0, 0);
          });
        }
        const settled: {
          readonly requestId: number;
          readonly progress: number;
          readonly scrollable: boolean;
        }[] = [];
        const docKey = `doc-r21-out-of-order-size-${item.name}-${String(withNativeMeasure)}:snap-1`;
        const view = render(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={null}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          triggerMockViewLayout(`reader-block-${block0.id}`, {
            y: 0,
            height: 38,
          });
          triggerMockViewLayout(`reader-block-${block2.id}`, {
            y: 76,
            height: 38,
          });
          triggerMockViewLayout(`reader-block-${lastBlock.id}`, {
            y: 59 * 38,
            height: 38,
          });
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({
            y: 76,
            contentHeight: 2400,
            viewportHeight: 600,
            width: 375,
          });
        });

        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(900, 1);

        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={item.firstPrefs}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );
        view.rerender(
          <ReaderSurface
            documentKey={docKey}
            plainText={projection.plainText}
            blocks={projection.blocks}
            highlights={[]}
            matches={[]}
            scrollRequest={{
              offset: 0,
              progress: 0.5,
              progressUnit: "scroll",
              requestId: 1,
            }}
            initialProgress={0.5}
            initialProgressUnit="scroll"
            legacySavedProgress={0.5}
            preferences={item.secondPrefs}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectionChange={() => {}}
            onHighlightAction={() => {}}
            onScrollProgress={() => {}}
            onScrollJumpSettled={(payload) => {
              settled.push(payload);
            }}
          />,
        );

        act(() => {
          triggerMockScrollViewContentSize(375, item.finalHeight);
          triggerMockScrollViewContentSize(375, item.staleHeight);
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 80));
        });
        expect(settled).toEqual([]);

        framesReady = true;
        act(() => {
          for (const [testID, frame] of finalFrames) {
            triggerMockViewLayout(testID, frame);
          }
        });
        expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
          item.expectedY,
          1,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]?.requestId).toBe(1);
        expect(settled[0]?.scrollable).toBe(true);
        view.unmount();
      }
    }
  });

  test("[criterion:READ-2] [criterion:READ-7] keeps completed fraction anchors aligned to maxScroll across multi-pass fallback reflows", async () => {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const buildUniformFrames = (rowHeight: number) => {
      const frames = new Map<
        string,
        { readonly y: number; readonly height: number }
      >();
      for (let i = 0; i < projection.blocks.length; i += 1) {
        const block = projection.blocks[i];
        if (block === undefined) continue;
        frames.set(`reader-block-${block.id}`, {
          y: i * rowHeight,
          height: rowHeight,
        });
      }
      return frames;
    };

    const initialFrames = buildUniformFrames(38);
    const directions = [
      {
        name: "shrink-then-grow",
        pass1RowHeight: 35,
        pass1Height: 2220,
        pass2RowHeight: 43,
        pass2Height: 2700,
        expectedPass1Y: 1620,
        expectedPass2Y: 2100,
      },
      {
        name: "grow-then-shrink",
        pass1RowHeight: 43,
        pass1Height: 2700,
        pass2RowHeight: 35,
        pass2Height: 2220,
        expectedPass1Y: 2100,
        expectedPass2Y: 1620,
      },
    ] as const;

    for (const dir of directions) {
      const pass1Frames = buildUniformFrames(dir.pass1RowHeight);
      const pass2Frames = buildUniformFrames(dir.pass2RowHeight);
      for (const withNativeMeasure of [false, true] as const) {
        for (const pass2Order of [
          "framesBeforeSize",
          "sizeBeforeFrames",
        ] as const) {
          resetMobileTestHarness();
          setTestPlatformOs("ios");
          let activeFrames = initialFrames;
          let activeHeight = 2400;
          if (withNativeMeasure) {
            setMockMeasureLayoutResolver(
              (testID) => activeFrames.get(testID) ?? null,
            );
            setMockInnerViewMeasureResolver((cb) => {
              cb(0, 0, 375, activeHeight, 0, 0);
            });
          }
          const progressEvents: number[] = [];
          const docKey = `doc-r22-completed-two-pass-${dir.name}-${String(withNativeMeasure)}-${pass2Order}:snap-1`;
          const view = render(
            <ReaderSurface
              documentKey={docKey}
              plainText={projection.plainText}
              blocks={projection.blocks}
              highlights={[]}
              matches={[]}
              scrollRequest={null}
              initialProgress={1}
              initialProgressUnit="utf16"
              preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 17 }}
              palette={GEIST_MOBILE_PALETTES.light}
              onSelectionChange={() => {}}
              onHighlightAction={() => {}}
              onScrollProgress={(progress) => {
                progressEvents.push(progress);
              }}
            />,
          );
          act(() => {
            triggerMockScrollViewLayout({ width: 375, height: 600 });
            triggerMockScrollViewContentSize(375, 2400);
            for (const [testID, frame] of initialFrames) {
              triggerMockViewLayout(testID, frame);
            }
          });
          expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(1800, 1);

          view.rerender(
            <ReaderSurface
              documentKey={docKey}
              plainText={projection.plainText}
              blocks={projection.blocks}
              highlights={[]}
              matches={[]}
              scrollRequest={null}
              initialProgress={1}
              initialProgressUnit="utf16"
              preferences={{ ...DEFAULT_READER_PREFERENCES, fontSize: 16 }}
              palette={GEIST_MOBILE_PALETTES.light}
              onSelectionChange={() => {}}
              onHighlightAction={() => {}}
              onScrollProgress={(progress) => {
                progressEvents.push(progress);
              }}
            />,
          );
          view.rerender(
            <ReaderSurface
              documentKey={docKey}
              plainText={projection.plainText}
              blocks={projection.blocks}
              highlights={[]}
              matches={[]}
              scrollRequest={null}
              initialProgress={1}
              initialProgressUnit="utf16"
              preferences={{
                ...DEFAULT_READER_PREFERENCES,
                fontSize: 16,
                fontFamily: "mono",
              }}
              palette={GEIST_MOBILE_PALETTES.light}
              onSelectionChange={() => {}}
              onHighlightAction={() => {}}
              onScrollProgress={(progress) => {
                progressEvents.push(progress);
              }}
            />,
          );

          activeFrames = pass1Frames;
          activeHeight = dir.pass1Height;
          act(() => {
            for (const [testID, frame] of pass1Frames) {
              triggerMockViewLayout(testID, frame);
            }
            triggerMockScrollViewContentSize(375, dir.pass1Height);
          });
          expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
            dir.expectedPass1Y,
            1,
          );

          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 80));
          });

          activeFrames = pass2Frames;
          activeHeight = dir.pass2Height;
          act(() => {
            if (pass2Order === "sizeBeforeFrames") {
              triggerMockScrollViewContentSize(375, dir.pass2Height);
              for (const [testID, frame] of pass2Frames) {
                triggerMockViewLayout(testID, frame);
              }
            } else {
              for (const [testID, frame] of pass2Frames) {
                triggerMockViewLayout(testID, frame);
              }
              triggerMockScrollViewContentSize(375, dir.pass2Height);
            }
          });
          expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
            dir.expectedPass2Y,
            1,
          );
          expect(progressEvents).toEqual([]);
          view.unmount();
        }
      }
    }
  });

  test("[criterion:READ-2] updates Android WebView jump and viewport progress after height resize, typography reflow, and drag", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, idx) =>
      idx === 49
        ? "# Chapter Ten"
        : `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const chapterBlock = projection.blocks[49];
    expect(chapterBlock).toBeDefined();
    if (chapterBlock === undefined) return;
    const expectedChapterProgress =
      Math.round(
        (chapterBlock.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const blockIndexById = new Map<string, number>();
    projection.blocks.forEach((block, idx) => {
      blockIndexById.set(block.id, idx);
    });

    const runScenario = (params: {
      readonly initialProgress: number;
      readonly initialProgressUnit?: "scroll" | "utf16";
      readonly startHeight: number;
      readonly startRowHeight?: number;
    }) => {
      const built = buildReaderWebViewHtml({
        documentKey: "doc-android-resize-progress:snap-1",
        nonce: "nonce-android-resize-progress-1234",
        plainText: projection.plainText,
        blocks: projection.blocks,
        media: [],
        mediaSlots: [],
        mediaDataUris: new Map(),
        highlights: [],
        matches: [],
        initialProgress: params.initialProgress,
        initialProgressUnit: params.initialProgressUnit ?? "utf16",
        preferences: DEFAULT_READER_PREFERENCES,
        palette: GEIST_MOBILE_PALETTES.light,
        maxContentWidth: 680,
      });

      let viewportHeight = params.startHeight;
      let rowHeight = params.startRowHeight ?? 44;
      let currentScrollY = 0;
      const rawMessages: unknown[] = [];

      const dom = new JSDOM(built.html, {
        runScripts: "dangerously",
        url: "about:blank",
        beforeParse(win) {
          Object.defineProperty(win, "ReactNativeWebView", {
            value: {
              postMessage(raw: string) {
                rawMessages.push(JSON.parse(raw));
              },
            },
            configurable: true,
          });
          Object.defineProperty(win, "innerHeight", {
            get: () => viewportHeight,
            configurable: true,
          });
          Object.defineProperty(win, "scrollY", {
            get: () => currentScrollY,
            configurable: true,
          });
          Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
            get: () => 24 + projection.blocks.length * rowHeight + 44,
            configurable: true,
          });
          Object.defineProperty(
            win.Element.prototype,
            "getBoundingClientRect",
            {
              value: function (this: Element) {
                const blockId = this.getAttribute("data-reader-block-id");
                const idx =
                  blockId !== null ? blockIndexById.get(blockId) : undefined;
                if (idx === undefined) {
                  return {
                    top: 0,
                    bottom: 0,
                    left: 0,
                    right: 0,
                    width: 0,
                    height: 0,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  };
                }
                const docTop = 24 + idx * rowHeight;
                return {
                  top: docTop - currentScrollY,
                  bottom: docTop + rowHeight - currentScrollY,
                  left: 0,
                  right: 680,
                  width: 680,
                  height: rowHeight,
                  x: 0,
                  y: docTop - currentScrollY,
                  toJSON: () => ({}),
                };
              },
              configurable: true,
            },
          );
          Object.defineProperty(win, "scrollTo", {
            value: (arg: number | { readonly top?: number }) => {
              const target =
                typeof arg === "number"
                  ? arg
                  : typeof arg.top === "number"
                    ? arg.top
                    : 0;
              const maxScroll = Math.max(
                0,
                win.document.documentElement.scrollHeight - viewportHeight,
              );
              currentScrollY = Math.max(0, Math.min(maxScroll, target));
            },
            configurable: true,
          });
        },
      });

      const readerApi = toRecord(Reflect.get(dom.window, "__almetiaReader"));
      const jumpTo = readerApi?.jumpTo;
      const applyUpdate = readerApi?.applyUpdate;
      expect(typeof jumpTo).toBe("function");
      expect(typeof applyUpdate).toBe("function");

      const parseAll = () =>
        rawMessages
          .map((item) =>
            parseReaderWebViewMessage(JSON.stringify(item), {
              expectedDocumentKey: "doc-android-resize-progress:snap-1",
              expectedNonce: built.nonce,
              plainText: projection.plainText,
            }),
          )
          .filter((item) => item !== null);

      return {
        dom,
        rawMessages,
        parseAll,
        setViewportHeight(next: number) {
          viewportHeight = next;
        },
        setRowHeight(next: number) {
          rowHeight = next;
        },
        getScrollY: () => currentScrollY,
        setScrollY(next: number) {
          currentScrollY = next;
        },
        jumpTo(req: {
          readonly requestId: number;
          readonly offset?: number;
          readonly progress?: number;
        }) {
          if (typeof jumpTo === "function") {
            jumpTo(req);
          }
        },
        applyUpdate(payload: Record<string, unknown>) {
          if (typeof applyUpdate === "function") {
            applyUpdate(payload);
          }
        },
      };
    };

    const shrink = runScenario({
      initialProgress: 0.5,
      initialProgressUnit: "scroll",
      startHeight: 900,
    });
    shrink.rawMessages.length = 0;
    shrink.jumpTo({ requestId: 1, offset: chapterBlock.startOffset });
    const shrinkInitialJump = shrink
      .parseAll()
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(shrinkInitialJump).toMatchObject({
      requestId: 1,
      progress: 1,
      scrollable: true,
    });

    shrink.rawMessages.length = 0;
    shrink.setViewportHeight(380);
    shrink.dom.window.dispatchEvent(new shrink.dom.window.Event("resize"));
    const shrinkAfterMessages = shrink.parseAll();
    expect(
      shrinkAfterMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    const shrinkReconciledJump = shrinkAfterMessages
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(shrinkReconciledJump).toBeDefined();
    expect(shrinkReconciledJump?.requestId).toBe(1);
    expect(shrinkReconciledJump?.scrollable).toBe(true);
    expect(shrinkReconciledJump?.progress).toBeCloseTo(
      expectedChapterProgress,
      5,
    );
    const shrinkReflowDone = shrinkAfterMessages
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(shrinkReflowDone?.progress).toBeCloseTo(expectedChapterProgress, 5);
    expect(shrinkReflowDone?.scrollable).toBe(true);
    shrink.dom.window.close();

    const grow = runScenario({
      initialProgress: 0.5,
      initialProgressUnit: "scroll",
      startHeight: 380,
    });
    grow.rawMessages.length = 0;
    grow.jumpTo({ requestId: 1, offset: chapterBlock.startOffset });
    const growInitialJump = grow
      .parseAll()
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(growInitialJump?.progress).toBeCloseTo(expectedChapterProgress, 5);

    grow.rawMessages.length = 0;
    grow.setViewportHeight(900);
    grow.setScrollY(
      Math.min(
        grow.getScrollY(),
        24 + projection.blocks.length * 44 + 44 - 900,
      ),
    );
    grow.dom.window.dispatchEvent(new grow.dom.window.Event("resize"));
    const growAfterMessages = grow.parseAll();
    expect(
      growAfterMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    const growReconciledJump = growAfterMessages
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(growReconciledJump).toMatchObject({
      requestId: 1,
      progress: 1,
      scrollable: true,
    });
    const growReflowDone = growAfterMessages
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(growReflowDone?.progress).toBe(1);
    expect(growReflowDone?.scrollable).toBe(true);
    grow.dom.window.close();

    const fontGrow = runScenario({
      initialProgress: 0.5,
      initialProgressUnit: "scroll",
      startHeight: 900,
      startRowHeight: 44,
    });
    fontGrow.rawMessages.length = 0;
    fontGrow.jumpTo({ requestId: 2, offset: chapterBlock.startOffset });
    expect(
      fontGrow
        .parseAll()
        .filter((m) => m.type === "jump_settled")
        .at(-1)?.progress,
    ).toBe(1);
    fontGrow.rawMessages.length = 0;
    fontGrow.setRowHeight(96);
    fontGrow.applyUpdate({ fontSize: 24 });
    const fontGrowMessages = fontGrow.parseAll();
    expect(
      fontGrowMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    const fontGrowJump = fontGrowMessages
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(fontGrowJump?.requestId).toBe(2);
    expect(fontGrowJump?.progress).toBeCloseTo(expectedChapterProgress, 5);
    fontGrow.dom.window.close();

    const completed = runScenario({
      initialProgress: 1,
      initialProgressUnit: "utf16",
      startHeight: 900,
    });
    completed.rawMessages.length = 0;
    completed.setViewportHeight(380);
    completed.dom.window.dispatchEvent(
      new completed.dom.window.Event("resize"),
    );
    const completedMessages = completed.parseAll();
    expect(
      completedMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    const completedReflow = completedMessages
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(completedReflow?.progress).toBe(1);
    expect(completedReflow?.scrollable).toBe(true);
    completed.dom.window.close();

    const dragThenResize = runScenario({
      initialProgress: 1,
      initialProgressUnit: "utf16",
      startHeight: 380,
    });
    dragThenResize.jumpTo({ requestId: 3, offset: chapterBlock.startOffset });
    await new Promise((resolve) => setTimeout(resolve, 50));
    dragThenResize.rawMessages.length = 0;
    dragThenResize.setScrollY(24 + 50 * 44 - 12);
    dragThenResize.dom.window.dispatchEvent(
      new dragThenResize.dom.window.Event("scroll"),
    );
    const dragScrollEvents = dragThenResize
      .parseAll()
      .filter((m) => m.type === "scroll_progress");
    expect(dragScrollEvents.length).toBeGreaterThanOrEqual(1);
    dragThenResize.rawMessages.length = 0;
    dragThenResize.setViewportHeight(900);
    dragThenResize.dom.window.dispatchEvent(
      new dragThenResize.dom.window.Event("resize"),
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    const afterDragResizeMessages = dragThenResize.parseAll();
    expect(
      afterDragResizeMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    expect(
      afterDragResizeMessages.filter((m) => m.type === "jump_settled"),
    ).toHaveLength(0);
    const afterDragReflow = afterDragResizeMessages
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(afterDragReflow?.progress).toBe(1);
    expect(afterDragReflow?.scrollable).toBe(true);
    dragThenResize.dom.window.close();
  });

  test("[criterion:READ-2] [criterion:READ-7] ignores delayed programmatic scroll echoes on Android WebView without writing progress or clearing Find targets", async () => {
    const paragraphs = Array.from({ length: 60 }, (_, idx) =>
      idx === 49
        ? "# Chapter Ten"
        : `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));
    const chapterBlock = projection.blocks[49];
    expect(chapterBlock).toBeDefined();
    if (chapterBlock === undefined) return;
    const expectedChapterProgress =
      Math.round(
        (chapterBlock.startOffset / projection.plainText.length) * 1_000_000,
      ) / 1_000_000;
    const blockIndexById = new Map<string, number>();
    projection.blocks.forEach((block, idx) => {
      blockIndexById.set(block.id, idx);
    });

    const mountDom = (params: {
      readonly initialProgress: number;
      readonly initialProgressUnit: "scroll" | "utf16";
      readonly startHeight: number;
    }) => {
      const built = buildReaderWebViewHtml({
        documentKey: "doc-android-delayed-scroll:snap-1",
        nonce: "nonce-android-delayed-scroll-1234",
        plainText: projection.plainText,
        blocks: projection.blocks,
        media: [],
        mediaSlots: [],
        mediaDataUris: new Map(),
        highlights: [],
        matches: [],
        initialProgress: params.initialProgress,
        initialProgressUnit: params.initialProgressUnit,
        preferences: DEFAULT_READER_PREFERENCES,
        palette: GEIST_MOBILE_PALETTES.light,
        maxContentWidth: 680,
      });
      let viewportHeight = params.startHeight;
      const rowHeight = 44;
      let currentScrollY = 0;
      const rawMessages: unknown[] = [];
      const dom = new JSDOM(built.html, {
        runScripts: "dangerously",
        url: "about:blank",
        beforeParse(win) {
          Object.defineProperty(win, "ReactNativeWebView", {
            value: {
              postMessage(raw: string) {
                rawMessages.push(JSON.parse(raw));
              },
            },
            configurable: true,
          });
          Object.defineProperty(win, "innerHeight", {
            get: () => viewportHeight,
            configurable: true,
          });
          Object.defineProperty(win, "scrollY", {
            get: () => currentScrollY,
            configurable: true,
          });
          Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
            get: () => 24 + projection.blocks.length * rowHeight + 44,
            configurable: true,
          });
          Object.defineProperty(
            win.Element.prototype,
            "getBoundingClientRect",
            {
              value: function (this: Element) {
                const blockId = this.getAttribute("data-reader-block-id");
                const idx =
                  blockId !== null ? blockIndexById.get(blockId) : undefined;
                if (idx === undefined) {
                  return {
                    top: 0,
                    bottom: 0,
                    left: 0,
                    right: 0,
                    width: 0,
                    height: 0,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  };
                }
                const docTop = 24 + idx * rowHeight;
                return {
                  top: docTop - currentScrollY,
                  bottom: docTop + rowHeight - currentScrollY,
                  left: 0,
                  right: 680,
                  width: 680,
                  height: rowHeight,
                  x: 0,
                  y: docTop - currentScrollY,
                  toJSON: () => ({}),
                };
              },
              configurable: true,
            },
          );
          Object.defineProperty(win, "scrollTo", {
            value: (arg: number | { readonly top?: number }) => {
              const target =
                typeof arg === "number"
                  ? arg
                  : typeof arg.top === "number"
                    ? arg.top
                    : 0;
              const maxScroll = Math.max(
                0,
                win.document.documentElement.scrollHeight - viewportHeight,
              );
              currentScrollY = Math.max(0, Math.min(maxScroll, target));
            },
            configurable: true,
          });
        },
      });
      const parseAll = () =>
        rawMessages
          .map((item) =>
            parseReaderWebViewMessage(JSON.stringify(item), {
              expectedDocumentKey: "doc-android-delayed-scroll:snap-1",
              expectedNonce: built.nonce,
              plainText: projection.plainText,
            }),
          )
          .filter((item) => item !== null);
      const readerApi = toRecord(Reflect.get(dom.window, "__almetiaReader"));
      return {
        dom,
        rawMessages,
        parseAll,
        setViewportHeight(next: number) {
          viewportHeight = next;
        },
        setScrollY(next: number) {
          currentScrollY = next;
        },
        jumpTo(req: { readonly requestId: number; readonly offset: number }) {
          const fn = readerApi?.jumpTo;
          if (typeof fn === "function") {
            fn(req);
          }
        },
      };
    };

    const restoreEcho = mountDom({
      initialProgress: 0.95,
      initialProgressUnit: "utf16",
      startHeight: 380,
    });
    await new Promise((resolve) => setTimeout(resolve, 95));
    restoreEcho.rawMessages.length = 0;
    restoreEcho.dom.window.dispatchEvent(
      new restoreEcho.dom.window.Event("scroll"),
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(
      restoreEcho.parseAll().filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    restoreEcho.dom.window.close();

    const findEcho = mountDom({
      initialProgress: 0.5,
      initialProgressUnit: "scroll",
      startHeight: 900,
    });
    findEcho.rawMessages.length = 0;
    findEcho.jumpTo({ requestId: 1, offset: chapterBlock.startOffset });
    await new Promise((resolve) => setTimeout(resolve, 95));
    findEcho.rawMessages.length = 0;
    findEcho.dom.window.dispatchEvent(new findEcho.dom.window.Event("scroll"));
    findEcho.setViewportHeight(380);
    findEcho.dom.window.dispatchEvent(new findEcho.dom.window.Event("resize"));
    await new Promise((resolve) => setTimeout(resolve, 180));
    const afterFindMessages = findEcho.parseAll();
    expect(
      afterFindMessages.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    const reconciledJump = afterFindMessages
      .filter((m) => m.type === "jump_settled")
      .at(-1);
    expect(reconciledJump).toBeDefined();
    expect(reconciledJump?.progress).toBeCloseTo(expectedChapterProgress, 5);
    const reflowMsg = afterFindMessages
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(reflowMsg?.progress).toBeCloseTo(expectedChapterProgress, 5);

    findEcho.rawMessages.length = 0;
    findEcho.setScrollY(24 + 52 * 44 - 12);
    findEcho.dom.window.dispatchEvent(new findEcho.dom.window.Event("scroll"));
    expect(
      findEcho.parseAll().filter((m) => m.type === "scroll_progress").length,
    ).toBeGreaterThanOrEqual(1);
    findEcho.dom.window.close();
  });

  test("[criterion:READ-2] [criterion:READ-7] preserves completed short-document bookmarks when shrinking from non-scrollable to scrollable on Android WebView and React Native fallback", () => {
    const shortParagraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const shortProjection = projectMarkdownToReaderText(
      shortParagraphs.join("\n\n"),
    );
    const blockIndexById = new Map<string, number>();
    shortProjection.blocks.forEach((block, idx) => {
      blockIndexById.set(block.id, idx);
    });

    const built = buildReaderWebViewHtml({
      documentKey: "doc-short-completed:snap-1",
      nonce: "nonce-short-completed-1234",
      plainText: shortProjection.plainText,
      blocks: shortProjection.blocks,
      media: [],
      mediaSlots: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 1,
      initialProgressUnit: "utf16",
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
      maxContentWidth: 680,
    });

    let viewportHeight = 900;
    const rowHeight = 44;
    const totalHeight = 24 + shortProjection.blocks.length * rowHeight + 44;
    let currentScrollY = 0;
    const rawMessages: unknown[] = [];

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
      beforeParse(win) {
        Object.defineProperty(win, "ReactNativeWebView", {
          value: {
            postMessage(raw: string) {
              rawMessages.push(JSON.parse(raw));
            },
          },
          configurable: true,
        });
        Object.defineProperty(win, "innerHeight", {
          get: () => viewportHeight,
          configurable: true,
        });
        Object.defineProperty(win, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
          get: () => totalHeight,
          configurable: true,
        });
        Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
          value: function (this: Element) {
            const blockId = this.getAttribute("data-reader-block-id");
            const idx =
              blockId !== null ? blockIndexById.get(blockId) : undefined;
            if (idx === undefined) {
              return {
                top: 0,
                bottom: 0,
                left: 0,
                right: 0,
                width: 0,
                height: 0,
                x: 0,
                y: 0,
                toJSON: () => ({}),
              };
            }
            const docTop = 24 + idx * rowHeight;
            return {
              top: docTop - currentScrollY,
              bottom: docTop + rowHeight - currentScrollY,
              left: 0,
              right: 680,
              width: 680,
              height: rowHeight,
              x: 0,
              y: docTop - currentScrollY,
              toJSON: () => ({}),
            };
          },
          configurable: true,
        });
        Object.defineProperty(win, "scrollTo", {
          value: (arg: number | { readonly top?: number }) => {
            const target =
              typeof arg === "number"
                ? arg
                : typeof arg.top === "number"
                  ? arg.top
                  : 0;
            const maxScroll = Math.max(0, totalHeight - viewportHeight);
            currentScrollY = Math.max(0, Math.min(maxScroll, target));
          },
          configurable: true,
        });
      },
    });

    rawMessages.length = 0;
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const afterShrink = rawMessages
      .map((item) =>
        parseReaderWebViewMessage(JSON.stringify(item), {
          expectedDocumentKey: "doc-short-completed:snap-1",
          expectedNonce: built.nonce,
          plainText: shortProjection.plainText,
        }),
      )
      .filter((item) => item !== null);
    expect(
      afterShrink.filter((m) => m.type === "scroll_progress"),
    ).toHaveLength(0);
    expect(currentScrollY).toBe(totalHeight - 380);
    expect(
      afterShrink.filter((m) => m.type === "reflow_done").at(-1),
    ).toMatchObject({
      progress: 1,
      scrollable: true,
    });

    rawMessages.length = 0;
    viewportHeight = 900;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    rawMessages.length = 0;
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const afterRoundTrip = rawMessages
      .map((item) =>
        parseReaderWebViewMessage(JSON.stringify(item), {
          expectedDocumentKey: "doc-short-completed:snap-1",
          expectedNonce: built.nonce,
          plainText: shortProjection.plainText,
        }),
      )
      .filter((item) => item !== null);
    expect(currentScrollY).toBe(totalHeight - 380);
    expect(
      afterRoundTrip.filter((m) => m.type === "reflow_done").at(-1),
    ).toMatchObject({
      progress: 1,
      scrollable: true,
    });
    dom.window.close();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const fallbackScrollEvents: number[] = [];
    const fallbackViewportEvents: Array<{
      readonly progress: number;
      readonly scrollable: boolean;
    }> = [];
    const fallbackView = render(
      <ReaderSurface
        documentKey="doc-short-completed-fb:snap-1"
        plainText={shortProjection.plainText}
        blocks={shortProjection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={1}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={(p) => fallbackScrollEvents.push(p)}
        onViewportProgressChange={(v) => fallbackViewportEvents.push(v)}
      />,
    );
    const fbContentHeight = shortProjection.blocks.length * 44 + 120;
    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 900 });
      triggerMockScrollViewContentSize(1024, fbContentHeight);
      shortProjection.blocks.forEach((b, i) => {
        triggerMockViewLayout(`reader-block-${b.id}`, {
          y: i * 44,
          height: 44,
        });
      });
    });
    fallbackViewportEvents.length = 0;
    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 380 });
    });
    expect(fallbackScrollEvents).toEqual([]);
    expect(getRecordedScrollCalls().at(-1)?.y).toBeCloseTo(
      fbContentHeight - 380,
      1,
    );
    expect(fallbackViewportEvents.at(-1)).toEqual({
      progress: 1,
      scrollable: true,
    });
    fallbackView.unmount();
  });

  test("[criterion:READ-2] [criterion:READ-7] preserves unclamped UTF-16 bookmark progress on Return, initial open, and unclamped resize across Android WebView and React Native fallback", async () => {
    const shortMarkdown = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    ).join("\n\n");
    const shortProjection = projectMarkdownToReaderText(shortMarkdown);
    const built = buildReaderWebViewHtml({
      documentKey: "doc-short-unclamped-41:snap-1",
      plainText: shortProjection.plainText,
      blocks: shortProjection.blocks,
      mediaSlots: [],
      media: [],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0.41,
      initialProgressUnit: "utf16",
      preferences: DEFAULT_READER_PREFERENCES,
      palette: GEIST_MOBILE_PALETTES.light,
    });

    const rawMessages: unknown[] = [];
    let viewportHeight = 380;
    let currentScrollY = 0;
    const rowHeight = 44;
    const totalHeight = 24 + shortProjection.blocks.length * rowHeight + 44;
    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      beforeParse(win) {
        Object.defineProperty(win, "ReactNativeWebView", {
          value: {
            postMessage: (data: string) => {
              rawMessages.push(JSON.parse(data));
            },
          },
          configurable: true,
        });
        Object.defineProperty(win, "innerHeight", {
          get: () => viewportHeight,
          configurable: true,
        });
        Object.defineProperty(win, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
          get: () => totalHeight,
          configurable: true,
        });
        Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
          value: function getBoundingClientRect(this: Element) {
            const blockId = this.getAttribute("data-reader-block-id");
            const idx =
              blockId !== null
                ? shortProjection.blocks.findIndex((b) => b.id === blockId)
                : -1;
            const docTop = idx >= 0 ? 24 + idx * rowHeight : 0;
            const height = idx >= 0 ? 24 : 0;
            return {
              top: docTop - currentScrollY,
              bottom: docTop + height - currentScrollY,
              left: 0,
              right: 1024,
              width: 1024,
              height,
              x: 0,
              y: docTop - currentScrollY,
              toJSON: () => ({}),
            };
          },
          configurable: true,
        });
        Object.defineProperty(win, "scrollTo", {
          value: (arg: number | { readonly top?: number }) => {
            const target =
              typeof arg === "number"
                ? arg
                : typeof arg.top === "number"
                  ? arg.top
                  : 0;
            const maxScroll = Math.max(0, totalHeight - viewportHeight);
            currentScrollY = Math.max(0, Math.min(maxScroll, target));
          },
          configurable: true,
        });
      },
    });

    const parseMessages = () =>
      rawMessages
        .map((item) =>
          parseReaderWebViewMessage(JSON.stringify(item), {
            expectedDocumentKey: "doc-short-unclamped-41:snap-1",
            expectedNonce: built.nonce,
            plainText: shortProjection.plainText,
          }),
        )
        .filter((item) => item !== null);

    expect(
      parseMessages().find((message) => message.type === "ready"),
    ).toMatchObject({
      progress: 0.41,
      scrollable: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 45));
    rawMessages.length = 0;
    currentScrollY = 0;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    rawMessages.length = 0;
    dom.window.eval(
      buildReaderWebViewJumpScript({
        requestId: 1,
        offset: 0,
        progress: 0.41,
        progressUnit: "utf16",
      }),
    );
    expect(
      parseMessages().find((message) => message.type === "jump_settled"),
    ).toMatchObject({
      requestId: 1,
      progress: 0.41,
      scrollable: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 45));
    rawMessages.length = 0;
    viewportHeight = 400;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(
      parseMessages()
        .filter((message) => message.type === "reflow_done")
        .at(-1),
    ).toMatchObject({
      progress: 0.41,
      scrollable: true,
    });

    rawMessages.length = 0;
    viewportHeight = 460;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(
      parseMessages()
        .filter((message) => message.type === "reflow_done")
        .at(-1),
    ).toMatchObject({
      progress: 1,
      scrollable: true,
    });
    dom.window.close();

    resetMobileTestHarness();
    setTestPlatformOs("ios");
    const fallbackInitialEvents: Array<{
      readonly progress: number;
      readonly scrollable: boolean;
    }> = [];
    const fallbackViewportEvents: Array<{
      readonly progress: number;
      readonly scrollable: boolean;
    }> = [];
    const fallbackView = render(
      <ReaderSurface
        documentKey="doc-short-unclamped-41-fb:snap-1"
        plainText={shortProjection.plainText}
        blocks={shortProjection.blocks}
        highlights={[]}
        matches={[]}
        scrollRequest={null}
        initialProgress={0.41}
        initialProgressUnit="utf16"
        preferences={DEFAULT_READER_PREFERENCES}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectionChange={() => {}}
        onHighlightAction={() => {}}
        onScrollProgress={() => {}}
        onInitialProgressSettled={(s) => fallbackInitialEvents.push(s)}
        onViewportProgressChange={(v) => fallbackViewportEvents.push(v)}
      />,
    );
    const fbContentHeight = shortProjection.blocks.length * 44 + 120;
    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 380 });
      triggerMockScrollViewContentSize(1024, fbContentHeight);
      shortProjection.blocks.forEach((b, i) => {
        triggerMockViewLayout(`reader-block-${b.id}`, {
          y: i * 44,
          height: 24,
        });
      });
    });
    expect(fallbackInitialEvents.at(-1)).toEqual({
      progress: 0.41,
      scrollable: true,
    });
    fallbackViewportEvents.length = 0;
    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 400 });
    });
    expect(fallbackViewportEvents).toEqual([]);
    act(() => {
      triggerMockScrollViewLayout({ width: 1024, height: 500 });
    });
    expect(fallbackViewportEvents.at(-1)).toEqual({
      progress: 1,
      scrollable: true,
    });
    fallbackView.unmount();
  });

  test("[criterion:READ-2] [criterion:READ-7] preserves intra-image media anchor and converted legacy readout across Android WebView resizes", async () => {
    const paragraphs = Array.from(
      { length: 12 },
      (_, idx) =>
        `Paragraph ${String(idx + 1).padStart(2, "0")} body text with fifty total chars.`,
    );
    const md = [
      ...paragraphs.slice(0, 4),
      "![Mid figure](almetia-media:33333333-3333-4333-8333-333333333333)",
      ...paragraphs.slice(4),
    ].join("\n\n");
    const proj = projectMarkdownToReaderText(md);
    const mediaSlot = proj.media[0];
    expect(mediaSlot).toBeDefined();
    if (mediaSlot === undefined) return;
    const blockIndexById = new Map(proj.blocks.map((b, i) => [b.id, i]));

    const built = buildReaderWebViewHtml({
      documentKey: "doc-android-legacy-media:snap-1",
      plainText: proj.plainText,
      blocks: proj.blocks,
      mediaSlots: proj.media,
      media: [
        {
          id: mediaSlot.id,
          mediaId: mediaSlot.mediaId,
          anchorOffset: mediaSlot.anchorOffset,
          alt: mediaSlot.alt,
          placement: mediaSlot.placement,
          localPath: null,
          width: 800,
          height: 900,
          state: "missing",
        },
      ],
      mediaDataUris: new Map(),
      highlights: [],
      matches: [],
      initialProgress: 0.41,
      initialProgressUnit: "scroll",
      preferences: { ...DEFAULT_READER_PREFERENCES, fontSize: 17 },
      palette: GEIST_MOBILE_PALETTES.light,
    });

    const rawMessages: unknown[] = [];
    let currentScrollY = 0;
    let viewportHeight = 380;
    const rowHeight = 44;
    const mediaTop = 24 + 4 * rowHeight;
    const mediaHeight = 900;
    const totalHeight = mediaTop + mediaHeight + 8 * rowHeight + 80;

    const dom = new JSDOM(built.html, {
      runScripts: "dangerously",
      url: "about:blank",
      beforeParse(win) {
        Object.defineProperty(win, "ReactNativeWebView", {
          value: {
            postMessage: (data: string) => {
              rawMessages.push(JSON.parse(data));
            },
          },
          configurable: true,
        });
        Object.defineProperty(win, "innerHeight", {
          get: () => viewportHeight,
          configurable: true,
        });
        Object.defineProperty(win, "scrollY", {
          get: () => currentScrollY,
          configurable: true,
        });
        Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
          get: () => totalHeight,
          configurable: true,
        });
        Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
          value: function (this: Element) {
            if (this.hasAttribute("data-reader-media-slot")) {
              return {
                top: mediaTop - currentScrollY,
                bottom: mediaTop + mediaHeight - currentScrollY,
                left: 0,
                right: 1024,
                width: 1024,
                height: mediaHeight,
                x: 0,
                y: mediaTop - currentScrollY,
                toJSON: () => ({}),
              };
            }
            const id = this.getAttribute("data-reader-block-id");
            const idx = id !== null ? blockIndexById.get(id) : undefined;
            if (idx === undefined) {
              return {
                top: 0,
                bottom: 0,
                left: 0,
                right: 0,
                width: 0,
                height: 0,
                x: 0,
                y: 0,
                toJSON: () => ({}),
              };
            }
            const docTop =
              idx < 4
                ? 24 + idx * rowHeight
                : mediaTop + mediaHeight + (idx - 4) * rowHeight;
            return {
              top: docTop - currentScrollY,
              bottom: docTop + rowHeight - currentScrollY,
              left: 0,
              right: 1024,
              width: 1024,
              height: rowHeight,
              x: 0,
              y: docTop - currentScrollY,
              toJSON: () => ({}),
            };
          },
          configurable: true,
        });
        Object.defineProperty(win, "scrollTo", {
          value: (arg: number | { readonly top?: number }) => {
            const target = typeof arg === "number" ? arg : (arg.top ?? 0);
            const maxScroll = Math.max(0, totalHeight - viewportHeight);
            currentScrollY = Math.max(0, Math.min(maxScroll, target));
          },
          configurable: true,
        });
      },
    });

    const parseMessages = () =>
      rawMessages
        .map((item) =>
          parseReaderWebViewMessage(JSON.stringify(item), {
            expectedDocumentKey: "doc-android-legacy-media:snap-1",
            expectedNonce: built.nonce,
            plainText: proj.plainText,
          }),
        )
        .filter((item) => item !== null);

    const ready = parseMessages().find((m) => m.type === "ready");
    expect(ready?.scrollable).toBe(true);
    const initialY = currentScrollY;
    const initialProgress = ready?.progress ?? -1;
    expect(initialY).toBeGreaterThan(mediaTop + 100);
    expect(initialY).toBeLessThan(mediaTop + mediaHeight - 100);

    await new Promise((resolve) => setTimeout(resolve, 45));
    rawMessages.length = 0;
    viewportHeight = 360;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
    const shrinkReflow = parseMessages()
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(shrinkReflow?.progress).toBe(initialProgress);
    expect(parseMessages().filter((m) => m.type === "scroll_progress")).toEqual(
      [],
    );

    rawMessages.length = 0;
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);

    rawMessages.length = 0;
    viewportHeight = 2400;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
    const roundTripReflow = parseMessages()
      .filter((m) => m.type === "reflow_done")
      .at(-1);
    expect(roundTripReflow?.progress).toBe(initialProgress);
    expect(parseMessages().filter((m) => m.type === "scroll_progress")).toEqual(
      [],
    );

    rawMessages.length = 0;
    dom.window.eval(
      buildReaderWebViewUpdateScript({
        fontSize: 20,
        lineHeightMultiple: DEFAULT_READER_PREFERENCES.lineHeightMultiple,
        fontFamily: DEFAULT_READER_PREFERENCES.fontFamily,
        horizontalMargin: 20,
        maxContentWidth: 680,
        textColor: GEIST_MOBILE_PALETTES.light.text,
        mutedColor: GEIST_MOBILE_PALETTES.light.textMuted,
        backgroundColor: GEIST_MOBILE_PALETTES.light.background,
        surfaceColor: GEIST_MOBILE_PALETTES.light.surface,
        borderColor: GEIST_MOBILE_PALETTES.light.border,
        accentColor: GEIST_MOBILE_PALETTES.light.accent,
      }),
    );
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
    expect(
      parseMessages()
        .filter((m) => m.type === "reflow_done")
        .at(-1)?.progress,
    ).toBe(initialProgress);

    rawMessages.length = 0;
    dom.window.eval(
      buildReaderWebViewJumpScript({
        offset: 0,
        requestId: 1,
        progress: 0.41,
        progressUnit: "scroll",
      }),
    );
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
    viewportHeight = 360;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    expect(Math.abs(currentScrollY - initialY)).toBeLessThanOrEqual(2);
    expect(
      parseMessages()
        .filter((m) => m.type === "reflow_done")
        .at(-1)?.progress,
    ).toBe(initialProgress);
    expect(parseMessages().filter((m) => m.type === "scroll_progress")).toEqual(
      [],
    );
    dom.window.close();
  });
});
