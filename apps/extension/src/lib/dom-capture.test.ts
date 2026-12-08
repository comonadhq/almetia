import { deflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import {
  ExtensionApiError,
  type ExtensionConfig,
  type FetchLike,
} from "./clipper";
import {
  captureDocumentHtmlSnapshot,
  uploadCapturedImages,
} from "./dom-capture";

const TEST_CONFIG: ExtensionConfig = {
  apiBaseUrl: "https://api.almetia.com",
  token: "alm_pat_dom_capture_test",
};

function makeValidPng(width = 16, height = 16): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const rawScanlines = new Uint8Array(height * (1 + width * 3));
  const idatPayload = new Uint8Array(deflateSync(rawScanlines));

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb8_8320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array): number => {
    let c = 0xffff_ffff;
    for (const byte of bytes) {
      c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    }
    return (c ^ 0xffff_ffff) >>> 0;
  };
  const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.byteLength);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(
      8 + data.byteLength,
      crc32(out.subarray(4, 8 + data.byteLength)),
    );
    return out;
  };

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makeChunk("IHDR", ihdr);
  const c2 = makeChunk("IDAT", idatPayload);
  const c3 = makeChunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(
    sig.byteLength + c1.byteLength + c2.byteLength + c3.byteLength,
  );
  full.set(sig, 0);
  full.set(c1, sig.byteLength);
  full.set(c2, sig.byteLength + c1.byteLength);
  full.set(c3, sig.byteLength + c1.byteLength + c2.byteLength);
  return full;
}

describe("DOM capture and cookie-gated image upload [control:b10-dom-and-highlights] [criterion:B10-CAPTURE-1]", () => {
  test("captures sanitized DOM without mutating the live page, resolves relative images, and falls back to url_only above cap", () => {
    const dom = new JSDOM(
      `<!doctype html>
      <html>
        <head>
          <title>Directory Essay</title>
          <script>window.__secret = 1;</script>
        </head>
        <body>
          <!-- remove me -->
          <article>
            <h1>Directory Essay</h1>
            <p>Research notes with relative and lazy images.</p>
            <img src="diagram.png" alt="Diagram" />
            <img data-src="https://cdn.example.invalid/lazy.png" alt="Lazy" />
            <img src="data:image/png;base64,AAAA" alt="Inline" />
            <svg width="40" height="40"><rect width="40" height="40" /></svg>
          </article>
        </body>
      </html>`,
      { url: "https://example.invalid/articles/" },
    );

    const captured = captureDocumentHtmlSnapshot(
      dom.window.document,
      "https://example.invalid/articles/",
    );
    expect(captured.mode).toBe("page_as_seen");
    expect(captured.truncatedToUrlOnly).toBe(false);
    expect(captured.html).not.toBeNull();
    expect(captured.html).not.toContain("<script");
    expect(captured.html).not.toContain("remove me");
    expect(captured.html).toContain(
      "https://example.invalid/articles/diagram.png",
    );
    expect(captured.html).toContain("https://cdn.example.invalid/lazy.png");
    expect(captured.html).toContain("<svg");
    expect(captured.candidateImageUrls).toEqual([
      "https://example.invalid/articles/diagram.png",
      "https://cdn.example.invalid/lazy.png",
    ]);
    expect(dom.window.document.querySelectorAll("script").length).toBe(1);

    const oversized = captureDocumentHtmlSnapshot(
      dom.window.document,
      "https://example.invalid/articles/",
      40,
    );
    expect(oversized.mode).toBe("url_only");
    expect(oversized.html).toBeNull();
    expect(oversized.truncatedToUrlOnly).toBe(true);
  });

  test("validates images with inspectImageBytes, deduplicates identical SHA-256 bytes, uploads with credentials omit, and falls back unreadable URLs to remoteMediaUrls", async () => {
    const validPng = makeValidPng(24, 24);
    const trackingPixel = makeValidPng(1, 1);
    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    );

    const mediaId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let createCalls = 0;
    let putCalls = 0;
    let finalizeCalls = 0;
    let putCredentials: RequestCredentials | undefined;

    const fakeFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/v1/media/uploads")) {
        createCalls += 1;
        return new Response(
          JSON.stringify({
            mediaId,
            storageKey: `space-1/${mediaId}`,
            uploadUrl: "https://storage.example.invalid/upload/signed-1",
            token: "signed-token",
            expiresAt: "2026-12-09T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://storage.example.invalid/upload/signed-1") {
        putCalls += 1;
        putCredentials = init?.credentials;
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/v1/media/finalize")) {
        finalizeCalls += 1;
        return new Response(
          JSON.stringify({
            media: {
              id: mediaId,
              spaceId: "11111111-1111-4111-8111-111111111111",
              storageKey: `space-1/${mediaId}`,
              contentHash: "a".repeat(64),
              mimeType: "image/png",
              byteSize: validPng.byteLength,
              width: 24,
              height: 24,
              origin: "clip",
              sourceUrl: "https://paywall.example.invalid/a.png",
              status: "ready",
              expiresAt: null,
              createdAt: "2026-12-08T20:00:00.000Z",
              updatedAt: "2026-12-08T20:00:00.000Z",
            },
            deduplicated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const result = await uploadCapturedImages(
      TEST_CONFIG,
      {
        candidateUrls: [
          "https://paywall.example.invalid/a.png",
          "https://paywall.example.invalid/a-duplicate.png",
          "https://paywall.example.invalid/pixel.png",
          "https://paywall.example.invalid/icon.svg",
          "https://cors-blocked.example.invalid/remote.jpg",
        ],
        fetchedImages: [
          {
            sourceUrl: "https://paywall.example.invalid/a.png",
            bytes: validPng,
          },
          {
            sourceUrl: "https://paywall.example.invalid/a-duplicate.png",
            bytes: validPng,
          },
          {
            sourceUrl: "https://paywall.example.invalid/pixel.png",
            bytes: trackingPixel,
          },
          {
            sourceUrl: "https://paywall.example.invalid/icon.svg",
            bytes: svgBytes,
          },
        ],
        concurrency: 3,
      },
      fakeFetch,
    );

    expect(createCalls).toBe(1);
    expect(putCalls).toBe(1);
    expect(finalizeCalls).toBe(1);
    expect(putCredentials).toBe("omit");
    expect(result.uploadedMedia).toEqual([
      { sourceUrl: "https://paywall.example.invalid/a.png", mediaId },
      {
        sourceUrl: "https://paywall.example.invalid/a-duplicate.png",
        mediaId,
      },
    ]);
    expect(result.remoteMediaUrls).toEqual([
      "https://cors-blocked.example.invalid/remote.jpg",
    ]);
    expect(result.uploadedCount).toBe(1);
    expect(result.deduplicatedCount).toBe(1);
    expect(result.skippedCount).toBe(2);
  });

  test("skips over-2048-char and blob URLs and aborts immediately on 401 without request storm", async () => {
    const validPng = makeValidPng(24, 24);
    const overLongUrl = `https://cdn.example.invalid/signed.png?sig=${"a".repeat(2100)}`;
    const blobUrl = "blob:https://example.invalid/1234-5678";

    const dom = new JSDOM(
      `<!doctype html><html><body>
        <img src="${overLongUrl}" />
        <img src="${blobUrl}" />
        <img src="https://cdn.example.invalid/ok.png" />
      </body></html>`,
    );
    const snap = captureDocumentHtmlSnapshot(
      dom.window.document,
      "https://example.invalid/",
    );
    expect(snap.candidateImageUrls).toEqual([
      "https://cdn.example.invalid/ok.png",
    ]);

    const injectedDom = new JSDOM(
      `<!doctype html><html><body>
        <article><p>Alpha <mark data-almetia-highlight-id="hl-1" style="background:yellow">highlighted</mark> text</p></article>
        <div data-almetia-highlight-host="true">Shadow toolbar</div>
      </body></html>`,
    );
    const cleaned = captureDocumentHtmlSnapshot(
      injectedDom.window.document,
      "https://example.invalid/article",
    );
    expect(cleaned.html).not.toContain("data-almetia-highlight-host");
    expect(cleaned.html).not.toContain("data-almetia-highlight-id");
    expect(cleaned.html).toContain("Alpha highlighted text");

    let blobUploadAttempts = 0;
    const blobRes = await uploadCapturedImages(
      TEST_CONFIG,
      {
        candidateUrls: [overLongUrl, blobUrl],
        fetchedImages: [{ sourceUrl: blobUrl, bytes: validPng }],
      },
      async () => {
        blobUploadAttempts += 1;
        return new Response("{}", { status: 200 });
      },
    );
    expect(blobUploadAttempts).toBe(0);
    expect(blobRes.uploadedMedia).toEqual([]);
    expect(blobRes.remoteMediaUrls).toEqual([]);

    let authCalls = 0;
    let thrown: unknown = null;
    try {
      await uploadCapturedImages(
        TEST_CONFIG,
        {
          candidateUrls: [
            "https://cdn.example.invalid/1.png",
            "https://cdn.example.invalid/2.png",
            "https://cdn.example.invalid/3.png",
          ],
          fetchedImages: [
            { sourceUrl: "https://cdn.example.invalid/1.png", bytes: validPng },
            {
              sourceUrl: "https://cdn.example.invalid/2.png",
              bytes: makeValidPng(25, 25),
            },
            {
              sourceUrl: "https://cdn.example.invalid/3.png",
              bytes: makeValidPng(26, 26),
            },
          ],
          concurrency: 1,
        },
        async () => {
          authCalls += 1;
          return new Response(JSON.stringify({ message: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(authCalls).toBe(1);
    expect(thrown instanceof ExtensionApiError).toBe(true);
    if (thrown instanceof ExtensionApiError) {
      expect(thrown.isAuthError).toBe(true);
    }
  });
});
