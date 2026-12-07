import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  type ExportBundleV1,
  ExportManifestV1Schema,
  listZipBinaryEntries,
  renderExportBundle,
} from "@almetia/schemas";
import { assembleExportZipBytes } from "./zip";

const SPACE_ID = "10000000-0000-4000-8000-000000000001";
const DOC_ID = "20000000-0000-4000-8000-000000000001";
const SNAP_ID = "30000000-0000-4000-8000-000000000001";
const MEDIA_ID = "40000000-0000-4000-8000-000000000001";
const TS = "2026-12-07T12:00:00.000Z";

function buildMediaBundle(
  imageBytes: Uint8Array,
  signedUrl: string,
): ExportBundleV1 {
  const contentHash = createHash("sha256").update(imageBytes).digest("hex");
  const manifest = ExportManifestV1Schema.parse({
    formatVersion: 1,
    exportedAt: TS,
    scope: { kind: "space" },
    space: { id: SPACE_ID, name: "Media Space" },
    sources: [],
    projects: [],
    documents: [
      {
        id: DOC_ID,
        sourceId: null,
        kind: "web",
        title: "Diagram Essay",
        author: null,
        canonicalUrl: "https://example.com/diagram",
        asin: null,
        externalId: null,
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
        readingProgress: 0,
        lastReadAt: null,
        wordCount: 50,
        aiSummary: null,
        metadata: {},
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    snapshots: [
      {
        id: SNAP_ID,
        documentId: DOC_ID,
        markdownContent: `![Diagram](almetia-media:${MEDIA_ID})`,
        sanitizedHtml: null,
        extractedWith: "defuddle",
        contentHash: "snap-1",
        mediaIds: [MEDIA_ID],
        capturedAt: TS,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    media: [
      {
        id: MEDIA_ID,
        path: `media/${MEDIA_ID}.png`,
        contentHash,
        mimeType: "image/png",
        byteSize: imageBytes.byteLength,
        width: 16,
        height: 16,
        origin: "upload",
        sourceUrl: null,
        createdAt: TS,
        updatedAt: TS,
      },
    ],
    highlights: [],
    notes: [],
    tags: [],
    projectItems: [],
    knowledgeLinks: [],
    learningEnrolments: [],
    recallCards: [],
    reviewEvents: [],
  });

  const base = renderExportBundle(manifest);
  return {
    ...base,
    mediaDownloads: [
      {
        mediaId: MEDIA_ID,
        path: `media/${MEDIA_ID}.png`,
        contentHash,
        byteSize: imageBytes.byteLength,
        url: signedUrl,
        expiresAt: "2026-12-07T12:10:00.000Z",
      },
    ],
  };
}

describe("assembleExportZipBytes [criterion:B06-EXPORT-1]", () => {
  const samplePng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80, 0xfe,
  ]);

  test("packs verified binary media into ZIP without writing signed URLs to manifest.json", async () => {
    const signedUrl =
      "http://127.0.0.1:54921/storage/v1/object/sign/document-media/token-secret";
    const bundle = buildMediaBundle(samplePng, signedUrl);
    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        expect(String(input)).toBe(signedUrl);
        return new Response(samplePng, { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    const { bytes, entryCount } = await assembleExportZipBytes(bundle, {
      fetchFn: mockFetch,
    });
    expect(entryCount).toBe(bundle.files.length + 1);

    const entries = listZipBinaryEntries(bytes);
    const mediaEntry = entries.find(
      (entry) => entry.path === `media/${MEDIA_ID}.png`,
    );
    expect(mediaEntry?.bytes).toEqual(samplePng);

    const manifestEntry = entries.find(
      (entry) => entry.path === "manifest.json",
    );
    const manifestText = new TextDecoder().decode(manifestEntry?.bytes);
    expect(manifestText).not.toContain("token-secret");
    expect(manifestText).not.toContain("mediaDownloads");
  });

  test("refreshes an expired signed URL once via refreshUrls and succeeds", async () => {
    const expiredUrl = "https://storage.almetia.test/expired";
    const freshUrl = "https://storage.almetia.test/fresh";
    const bundle = buildMediaBundle(samplePng, expiredUrl);
    const requestedUrls: string[] = [];
    let refreshCount = 0;

    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === expiredUrl) {
          return new Response("Expired", { status: 403 });
        }
        return new Response(samplePng, { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    const { bytes } = await assembleExportZipBytes(bundle, {
      fetchFn: mockFetch,
      refreshUrls: async (ids) => {
        refreshCount += 1;
        expect(ids).toEqual([MEDIA_ID]);
        return new Map([[MEDIA_ID, freshUrl]]);
      },
    });

    expect(refreshCount).toBe(1);
    expect(requestedUrls).toEqual([expiredUrl, freshUrl]);
    const mediaEntry = listZipBinaryEntries(bytes).find(
      (entry) => entry.path === `media/${MEDIA_ID}.png`,
    );
    expect(mediaEntry?.bytes).toEqual(samplePng);
  });

  test("fails closed when a ready media object is missing or corrupt", async () => {
    const url = "https://storage.almetia.test/item";
    const bundle = buildMediaBundle(samplePng, url);

    const missingFetch: typeof fetch = Object.assign(
      async () => new Response("Not Found", { status: 404 }),
      { preconnect: fetch.preconnect },
    );
    await expect(
      assembleExportZipBytes(bundle, { fetchFn: missingFetch }),
    ).rejects.toThrow(/HTTP 404/i);

    const tampered = new Uint8Array(samplePng);
    tampered[tampered.length - 1] = 0x00;
    const corruptFetch: typeof fetch = Object.assign(
      async () => new Response(tampered, { status: 200 }),
      { preconnect: fetch.preconnect },
    );
    await expect(
      assembleExportZipBytes(bundle, { fetchFn: corruptFetch }),
    ).rejects.toThrow(/SHA-256 verification failed/i);
  });

  test("bounds concurrent media blob downloads while assembling multi-image ZIP exports", async () => {
    const baseBundle = buildMediaBundle(samplePng, "https://storage.local/0");
    const count = 10;
    const contentHash = createHash("sha256").update(samplePng).digest("hex");
    const mediaItems = Array.from({ length: count }, (_, idx) => {
      const id = `40000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;
      return {
        id,
        path: `media/${id}.png`,
        contentHash,
        mimeType: "image/png" as const,
        byteSize: samplePng.byteLength,
        width: 16,
        height: 16,
        origin: "upload" as const,
        sourceUrl: null,
        createdAt: TS,
        updatedAt: TS,
      };
    });
    const manifest = ExportManifestV1Schema.parse({
      ...baseBundle.manifest,
      media: mediaItems,
    });
    const multiBundle: ExportBundleV1 = {
      ...renderExportBundle(manifest),
      mediaDownloads: mediaItems.map((item) => ({
        mediaId: item.id,
        path: item.path,
        contentHash: item.contentHash,
        byteSize: item.byteSize,
        url: `https://storage.local/${item.id}`,
        expiresAt: "2026-12-07T12:10:00.000Z",
      })),
    };

    let active = 0;
    let peak = 0;
    const mockFetch: typeof fetch = Object.assign(
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return new Response(samplePng, { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    const { entryCount } = await assembleExportZipBytes(multiBundle, {
      fetchFn: mockFetch,
    });
    expect(entryCount).toBe(multiBundle.files.length + count);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });
});
