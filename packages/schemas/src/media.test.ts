import { describe, expect, test } from "bun:test";
import {
  encodeStorageKey,
  exportMediaPathFor,
  formatMediaRef,
  inspectImageBytes,
  isStorageObjectNotFound,
  MAX_MEDIA_BYTES,
  MediaCreateUploadInputSchema,
  MediaFinalizeInputSchema,
  parseMediaRef,
  storageKeyFor,
} from "./media";

function u16BE(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function u16LE(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u32LE(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function pngChunkCrc32(bytes: readonly number[]): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte & 0xff;
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: readonly number[]): number[] {
  const typeAndData = [...ascii(type), ...data];
  return [
    ...u32BE(data.length),
    ...typeAndData,
    ...u32BE(pngChunkCrc32(typeAndData)),
  ];
}

function makePng(width: number, height: number): Uint8Array {
  const ihdrData = [...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0];
  const idatData = [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", ihdrData),
    ...pngChunk("IDAT", idatData),
    ...pngChunk("IEND", []),
  ]);
}

function makeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    ...u16BE(16),
    ...ascii("JFIF"),
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00,
    0xff,
    0xc0,
    ...u16BE(11),
    0x08,
    ...u16BE(height),
    ...u16BE(width),
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xda,
    ...u16BE(8),
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0x00,
    0xff,
    0xd9,
  ]);
}

function makeGif(width: number, height: number): Uint8Array {
  return new Uint8Array([
    ...ascii("GIF89a"),
    ...u16LE(width),
    ...u16LE(height),
    0x80,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0xff,
    0xff,
    0xff,
    0x2c,
    ...u16LE(0),
    ...u16LE(0),
    ...u16LE(width),
    ...u16LE(height),
    0x00,
    0x02,
    0x02,
    0x4c,
    0x01,
    0x00,
    0x3b,
  ]);
}

function makeWebpVp8l(width: number, height: number): Uint8Array {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const chunkPayload = [0x2f, ...u32LE(bits), 0x00, 0x00, 0x00, 0x00, 0x00];
  const riffSize = 4 + 8 + chunkPayload.length;
  return new Uint8Array([
    ...ascii("RIFF"),
    ...u32LE(riffSize),
    ...ascii("WEBP"),
    ...ascii("VP8L"),
    ...u32LE(chunkPayload.length),
    ...chunkPayload,
  ]);
}

function makeWebpVp8x(width: number, height: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  const vp8xPayload = [
    0x00,
    0x00,
    0x00,
    0x00,
    w & 0xff,
    (w >>> 8) & 0xff,
    (w >>> 16) & 0xff,
    h & 0xff,
    (h >>> 8) & 0xff,
    (h >>> 16) & 0xff,
  ];
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const vp8lPayload = [0x2f, ...u32LE(bits), 0x00, 0x00, 0x00, 0x00, 0x00];
  const riffSize = 4 + 8 + vp8xPayload.length + 8 + vp8lPayload.length;
  return new Uint8Array([
    ...ascii("RIFF"),
    ...u32LE(riffSize),
    ...ascii("WEBP"),
    ...ascii("VP8X"),
    ...u32LE(vp8xPayload.length),
    ...vp8xPayload,
    ...ascii("VP8L"),
    ...u32LE(vp8lPayload.length),
    ...vp8lPayload,
  ]);
}

function isoBox(type: string, payload: readonly number[]): number[] {
  return [...u32BE(8 + payload.length), ...ascii(type), ...payload];
}

function makeAvif(width: number, height: number): Uint8Array {
  const ftyp = isoBox("ftyp", [
    ...ascii("avif"),
    ...u32BE(0),
    ...ascii("mif1"),
    ...ascii("avif"),
  ]);
  const ispe = isoBox("ispe", [0, 0, 0, 0, ...u32BE(width), ...u32BE(height)]);
  const ipco = isoBox("ipco", ispe);
  const iprp = isoBox("iprp", ipco);
  const meta = isoBox("meta", [0, 0, 0, 0, ...iprp]);
  const mdat = isoBox("mdat", [0x12, 0x00, 0x0a, 0x00]);
  return new Uint8Array([...ftyp, ...meta, ...mdat]);
}

describe("Document Media schemas and binary inspection", () => {
  test("formats and parses storage keys, media refs, and export paths deterministically", () => {
    const spaceId = "10000000-0000-4000-8000-00000000000A";
    const mediaId = "20000000-0000-4000-8000-00000000000B";
    expect(storageKeyFor(spaceId, mediaId)).toBe(
      "10000000-0000-4000-8000-00000000000a/20000000-0000-4000-8000-00000000000b",
    );
    expect(formatMediaRef(mediaId)).toBe(
      "almetia-media:20000000-0000-4000-8000-00000000000b",
    );
    expect(parseMediaRef(`almetia-media:${mediaId}`)).toBe(
      mediaId.toLowerCase(),
    );
    expect(parseMediaRef("https://example.com/image.png")).toBeNull();
    expect(parseMediaRef("almetia-media:not-a-uuid")).toBeNull();
    expect(exportMediaPathFor(mediaId, "image/jpeg")).toBe(
      "media/20000000-0000-4000-8000-00000000000b.jpg",
    );
    expect(exportMediaPathFor(mediaId, "image/avif")).toBe(
      "media/20000000-0000-4000-8000-00000000000b.avif",
    );
    expect(encodeStorageKey("space a/media#1")).toBe("space%20a/media%231");
  });

  test("isStorageObjectNotFound distinguishes missing objects from missing buckets", () => {
    expect(
      isStorageObjectNotFound(
        400,
        JSON.stringify({
          statusCode: "404",
          error: "not_found",
          message: "Object not found",
        }),
      ),
    ).toBe(true);
    expect(
      isStorageObjectNotFound(
        404,
        JSON.stringify({ statusCode: "404", message: "Object not found" }),
      ),
    ).toBe(true);
    expect(
      isStorageObjectNotFound(
        400,
        JSON.stringify({
          statusCode: "404",
          error: "Bucket not found",
          message: "Bucket not found",
        }),
      ),
    ).toBe(false);
    expect(
      isStorageObjectNotFound(
        404,
        JSON.stringify({
          statusCode: "404",
          error: "Bucket not found",
          message: "Bucket not found",
        }),
      ),
    ).toBe(false);
    expect(isStorageObjectNotFound(400, "not_found raw text")).toBe(false);
  });

  test("rejects snapshotId without documentId on upload and finalize inputs", () => {
    const snapId = "30000000-0000-4000-8000-000000000001";
    const mediaId = "40000000-0000-4000-8000-000000000001";
    expect(
      MediaCreateUploadInputSchema.safeParse({
        mimeType: "image/png",
        byteSize: 1024,
        snapshotId: snapId,
      }).success,
    ).toBe(false);
    expect(
      MediaFinalizeInputSchema.safeParse({
        mediaId,
        snapshotId: snapId,
      }).success,
    ).toBe(false);
  });

  test("inspectImageBytes parses valid PNG, JPEG, GIF, WebP, and AVIF images", () => {
    const validPng = makePng(320, 240);
    expect(inspectImageBytes(validPng)).toEqual({
      ok: true,
      mimeType: "image/png",
      width: 320,
      height: 240,
      byteSize: validPng.byteLength,
    });
    expect(inspectImageBytes(makeJpeg(640, 480))).toMatchObject({
      ok: true,
      mimeType: "image/jpeg",
      width: 640,
      height: 480,
    });
    expect(inspectImageBytes(makeGif(80, 60))).toMatchObject({
      ok: true,
      mimeType: "image/gif",
      width: 80,
      height: 60,
    });
    expect(inspectImageBytes(makeWebpVp8l(200, 150))).toMatchObject({
      ok: true,
      mimeType: "image/webp",
      width: 200,
      height: 150,
    });
    expect(inspectImageBytes(makeWebpVp8x(800, 600))).toMatchObject({
      ok: true,
      mimeType: "image/webp",
      width: 800,
      height: 600,
    });
    expect(inspectImageBytes(makeAvif(1024, 768))).toMatchObject({
      ok: true,
      mimeType: "image/avif",
      width: 1024,
      height: 768,
    });
  });

  test("inspectImageBytes rejects SVG, 1x1 tracking pixels, truncated files, unsupported bytes, and oversized payloads", () => {
    expect(inspectImageBytes(new Uint8Array(0))).toMatchObject({
      ok: false,
      reason: "empty",
    });

    const oversized = new Uint8Array(MAX_MEDIA_BYTES + 1);
    expect(inspectImageBytes(oversized)).toMatchObject({
      ok: false,
      reason: "too_large",
    });

    const svgBytes = new TextEncoder().encode(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect(inspectImageBytes(svgBytes)).toMatchObject({
      ok: false,
      reason: "svg_rejected",
    });

    const bomSvg = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode("<svg width='10' height='10'></svg>"),
    ]);
    expect(inspectImageBytes(bomSvg)).toMatchObject({
      ok: false,
      reason: "svg_rejected",
    });

    expect(inspectImageBytes(makePng(1, 1))).toMatchObject({
      ok: false,
      reason: "tracking_pixel",
    });
    expect(inspectImageBytes(makeGif(1, 1))).toMatchObject({
      ok: false,
      reason: "tracking_pixel",
    });
    expect(inspectImageBytes(makeWebpVp8l(1, 1))).toMatchObject({
      ok: false,
      reason: "tracking_pixel",
    });

    const truncatedPng = makePng(100, 100).subarray(0, 28);
    expect(inspectImageBytes(truncatedPng)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
    const truncatedJpeg = makeJpeg(100, 100).subarray(0, 40);
    expect(inspectImageBytes(truncatedJpeg)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
    const truncatedGif = makeGif(100, 100).subarray(0, 13);
    expect(inspectImageBytes(truncatedGif)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const headerOnlyPng = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...u32BE(13),
      ...ascii("IHDR"),
      ...u32BE(64),
      ...u32BE(64),
      8,
      2,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...u32BE(0),
      ...ascii("IEND"),
      0,
      0,
      0,
      0,
    ]);
    expect(inspectImageBytes(headerOnlyPng)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const emptyScanJpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xc0,
      ...u16BE(11),
      0x08,
      ...u16BE(64),
      ...u16BE(64),
      0x01,
      0x01,
      0x11,
      0x00,
      0xff,
      0xda,
      ...u16BE(8),
      0x01,
      0x01,
      0x00,
      0x00,
      0x3f,
      0x00,
      0xff,
      0xd9,
    ]);
    expect(inspectImageBytes(emptyScanJpeg)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const frameLessGif = new Uint8Array([
      ...ascii("GIF89a"),
      ...u16LE(64),
      ...u16LE(64),
      0x00,
      0x00,
      0x00,
      0x3b,
    ]);
    expect(inspectImageBytes(frameLessGif)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const headerOnlyVp8x = new Uint8Array([
      ...ascii("RIFF"),
      ...u32LE(22),
      ...ascii("WEBP"),
      ...ascii("VP8X"),
      ...u32LE(10),
      0,
      0,
      0,
      0,
      63,
      0,
      0,
      63,
      0,
      0,
    ]);
    expect(inspectImageBytes(headerOnlyVp8x)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const mdatLessAvif = new Uint8Array([
      ...isoBox("ftyp", [...ascii("avif"), ...u32BE(0), ...ascii("avif")]),
      ...isoBox("meta", [
        0,
        0,
        0,
        0,
        ...isoBox("iprp", [
          ...isoBox("ipco", [
            ...isoBox("ispe", [0, 0, 0, 0, ...u32BE(64), ...u32BE(64)]),
          ]),
        ]),
      ]),
    ]);
    expect(inspectImageBytes(mdatLessAvif)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
    const truncatedWebp = makeWebpVp8l(100, 100).subarray(0, 26);
    expect(inspectImageBytes(truncatedWebp)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
    const truncatedAvif = makeAvif(100, 100).subarray(0, 32);
    expect(inspectImageBytes(truncatedAvif)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    expect(
      inspectImageBytes(new TextEncoder().encode("plain text payload")),
    ).toMatchObject({
      ok: false,
      reason: "unsupported_format",
    });
  });

  test("rejects PNG payloads with invalid zlib IDAT data, invalid IHDR fields, or pixel area exceeding 40 MP [criterion:B07-VALIDATE-1] [control:b07-validate-png]", () => {
    const buildPngWithIdat = (
      width: number,
      height: number,
      idatBytes: readonly number[],
      ihdrTail: readonly [number, number, number, number, number] = [
        8, 2, 0, 0, 0,
      ],
    ): Uint8Array =>
      new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...pngChunk("IHDR", [...u32BE(width), ...u32BE(height), ...ihdrTail]),
        ...pngChunk("IDAT", idatBytes),
        ...pngChunk("IEND", []),
      ]);

    const badZlibHeader = buildPngWithIdat(
      2,
      2,
      [0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02],
    );
    expect(inspectImageBytes(badZlibHeader)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const badDeflateBtype = buildPngWithIdat(
      2,
      2,
      [0x78, 0x9c, 0x06, 0x00, 0x00, 0x00, 0x01],
    );
    expect(inspectImageBytes(badDeflateBtype)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const badStoredNlen = buildPngWithIdat(
      2,
      2,
      [
        0x78, 0x9c, 0x01, 0x04, 0x00, 0x00, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0x00,
        0x00, 0x00, 0x01,
      ],
    );
    expect(inspectImageBytes(badStoredNlen)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const badIhdrCompression = buildPngWithIdat(
      8,
      8,
      [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01],
      [8, 2, 1, 0, 0],
    );
    expect(inspectImageBytes(badIhdrCompression)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const pixelBomb = makePng(10_000, 10_000);
    expect(inspectImageBytes(pixelBomb)).toMatchObject({
      ok: false,
      reason: "too_large",
    });

    const validZlib = [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01];
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    const indexedMissingPlte = buildPngWithIdat(
      4,
      4,
      validZlib,
      [8, 3, 0, 0, 0],
    );
    expect(inspectImageBytes(indexedMissingPlte)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const indexedWithValidPlte = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 3, 0, 0, 0]),
      ...pngChunk("PLTE", [0, 0, 0, 255, 255, 255]),
      ...pngChunk("IDAT", validZlib),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(indexedWithValidPlte)).toMatchObject({
      ok: true,
      mimeType: "image/png",
      width: 4,
      height: 4,
    });

    const indexedPlteAfterIdat = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 3, 0, 0, 0]),
      ...pngChunk("IDAT", validZlib),
      ...pngChunk("PLTE", [0, 0, 0]),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(indexedPlteAfterIdat)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const badPlteLen = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 3, 0, 0, 0]),
      ...pngChunk("PLTE", [0, 0]),
      ...pngChunk("IDAT", validZlib),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(badPlteLen)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const plteInGrayscale = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 0, 0, 0, 0]),
      ...pngChunk("PLTE", [0, 0, 0]),
      ...pngChunk("IDAT", validZlib),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(plteInGrayscale)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const nonConsecutiveIdat = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 2, 0, 0, 0]),
      ...pngChunk("IDAT", validZlib.slice(0, 4)),
      ...pngChunk("tEXt", [0x61, 0x00, 0x62]),
      ...pngChunk("IDAT", validZlib.slice(4)),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(nonConsecutiveIdat)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const badIdatCrc = makePng(4, 4);
    const idatCrcOffset = 8 + (12 + 13) + (8 + validZlib.length);
    badIdatCrc[idatCrcOffset] = (badIdatCrc[idatCrcOffset] ?? 0) ^ 0xff;
    expect(inspectImageBytes(badIdatCrc)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });

    const unknownCriticalChunk = new Uint8Array([
      ...pngSig,
      ...pngChunk("IHDR", [...u32BE(4), ...u32BE(4), 8, 2, 0, 0, 0]),
      ...pngChunk("ABCD", [1, 2, 3, 4]),
      ...pngChunk("IDAT", validZlib),
      ...pngChunk("IEND", []),
    ]);
    expect(inspectImageBytes(unknownCriticalChunk)).toMatchObject({
      ok: false,
      reason: "corrupt_header",
    });
  });
});
