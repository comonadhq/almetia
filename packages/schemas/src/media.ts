import { z } from "zod";

export const MEDIA_BUCKET = "document-media" as const;
export const MAX_MEDIA_BYTES = 10_485_760;
export const MAX_MEDIA_PER_DOCUMENT = 200;
export const MAX_MEDIA_RESOLVE_IDS = 100;
export const SIGNED_MEDIA_URL_TTL_SECONDS = 600;
export const PENDING_MEDIA_TTL_MINUTES = 15;
export const UNATTACHED_MEDIA_TTL_HOURS = 24;
export const ALMETIA_MEDIA_URI_PREFIX = "almetia-media:" as const;
const MAX_IMAGE_DIMENSION = 65_535;
export const MAX_DECODED_IMAGE_PIXELS = 40_000_000;

export const MEDIA_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;

export const MediaMimeSchema = z.enum(MEDIA_MIME_TYPES);
export type MediaMime = z.infer<typeof MediaMimeSchema>;

export const MEDIA_EXTENSIONS: Readonly<Record<MediaMime, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export function extensionForMediaMime(mime: MediaMime): string {
  return MEDIA_EXTENSIONS[mime];
}

export const MediaOriginSchema = z.enum(["rehost", "upload", "clip", "share"]);
export type MediaOrigin = z.infer<typeof MediaOriginSchema>;

export const MediaStatusSchema = z.enum(["pending", "ready"]);
export type MediaStatus = z.infer<typeof MediaStatusSchema>;

export const MediaIdSchema = z.uuid();
export type MediaId = z.infer<typeof MediaIdSchema>;

export const MediaSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export type MediaSha256 = z.infer<typeof MediaSha256Schema>;

const IsoDatetimeSchema = z.iso.datetime({ offset: true });
const MEDIA_REF_PATTERN =
  /^almetia-media:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function storageKeyFor(spaceId: string, mediaId: string): string {
  return `${spaceId.toLowerCase()}/${mediaId.toLowerCase()}`;
}

export function formatMediaRef(mediaId: string): string {
  return `${ALMETIA_MEDIA_URI_PREFIX}${mediaId.toLowerCase()}`;
}

export function parseMediaRef(uri: string): string | null {
  const match = MEDIA_REF_PATTERN.exec(uri.trim());
  const id = match?.[1];
  return id === undefined ? null : id.toLowerCase();
}

export function exportMediaPathFor(
  mediaId: string,
  mimeType: MediaMime,
): string {
  return `media/${mediaId.toLowerCase()}.${extensionForMediaMime(mimeType)}`;
}

export const DocumentMediaSchema = z.strictObject({
  id: MediaIdSchema,
  spaceId: z.uuid(),
  storageKey: z.string().min(1),
  contentHash: MediaSha256Schema.nullable(),
  mimeType: MediaMimeSchema,
  byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  origin: MediaOriginSchema,
  sourceUrl: z.string().nullable(),
  status: MediaStatusSchema,
  expiresAt: IsoDatetimeSchema.nullable(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type DocumentMedia = z.infer<typeof DocumentMediaSchema>;

export const MediaCreateUploadInputSchema = z
  .strictObject({
    mimeType: MediaMimeSchema,
    byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
    origin: MediaOriginSchema.default("upload"),
    documentId: z.uuid().optional(),
    snapshotId: z.uuid().optional(),
    sourceUrl: z.url().max(2048).optional(),
  })
  .refine(
    (input) => input.snapshotId === undefined || input.documentId !== undefined,
    { message: "snapshotId requires documentId" },
  );
export type MediaCreateUploadInput = z.infer<
  typeof MediaCreateUploadInputSchema
>;

export const MediaCreateUploadResultSchema = z.strictObject({
  mediaId: MediaIdSchema,
  storageKey: z.string().min(1),
  uploadUrl: z.url(),
  token: z.string().min(1),
  expiresAt: IsoDatetimeSchema,
});
export type MediaCreateUploadResult = z.infer<
  typeof MediaCreateUploadResultSchema
>;

export const MediaFinalizeInputSchema = z
  .strictObject({
    mediaId: MediaIdSchema,
    expectedSha256: MediaSha256Schema.optional(),
    documentId: z.uuid().optional(),
    snapshotId: z.uuid().optional(),
  })
  .refine(
    (input) => input.snapshotId === undefined || input.documentId !== undefined,
    { message: "snapshotId requires documentId" },
  );
export type MediaFinalizeInput = z.infer<typeof MediaFinalizeInputSchema>;

export const MediaFinalizeResultSchema = z.strictObject({
  media: DocumentMediaSchema,
  deduplicated: z.boolean(),
});
export type MediaFinalizeResult = z.infer<typeof MediaFinalizeResultSchema>;

export const MediaResolveInputSchema = z.strictObject({
  mediaIds: z.array(MediaIdSchema).min(1).max(MAX_MEDIA_RESOLVE_IDS),
});
export type MediaResolveInput = z.infer<typeof MediaResolveInputSchema>;

export const ResolvedMediaItemSchema = z.strictObject({
  mediaId: MediaIdSchema,
  mimeType: MediaMimeSchema,
  byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  contentHash: MediaSha256Schema,
  url: z.url(),
  expiresAt: IsoDatetimeSchema,
});
export type ResolvedMediaItem = z.infer<typeof ResolvedMediaItemSchema>;

export const MediaResolveResultSchema = z.strictObject({
  items: z.array(ResolvedMediaItemSchema),
});
export type MediaResolveResult = z.infer<typeof MediaResolveResultSchema>;

export const MAX_REHOST_FAILED_URLS_STORED = 50;
export const MAX_REHOST_FAILED_URL_HASHES_STORED = 800;

export const SnapshotMediaRehostStateSchema = z.object({
  snapshotId: z.uuid(),
  contentHash: z.string().min(1),
  claimToken: z.uuid(),
  status: z.enum(["queued", "running", "done", "partial"]),
  claimedAt: z.string(),
  leaseExpiresAt: z.string(),
  dispatchConfirmed: z.boolean().default(false),
  completedAt: z.string().nullable().default(null),
  rehostedCount: z.number().int().nonnegative().default(0),
  skippedCount: z.number().int().nonnegative().default(0),
  failedUrls: z
    .array(z.string())
    .max(MAX_REHOST_FAILED_URLS_STORED)
    .default([]),
  failedUrlHashes: z
    .array(z.string().min(16).max(64))
    .max(MAX_REHOST_FAILED_URL_HASHES_STORED)
    .default([]),
  transientScanCursor: z.number().int().nonnegative().default(0),
  retryCount: z.number().int().nonnegative().default(0),
  followUpFromClaimToken: z.uuid().nullable().optional(),
});
export type SnapshotMediaRehostState = z.infer<
  typeof SnapshotMediaRehostStateSchema
>;

export const RenderedFallbackJsonSchema = z.object({
  html: z.string(),
  finalUrl: z.string().optional(),
});
export type RenderedFallbackJson = z.infer<typeof RenderedFallbackJsonSchema>;

export const DocumentRehostMediaInputSchema = z.strictObject({
  documentId: z.uuid(),
  force: z.boolean().optional(),
});
export type DocumentRehostMediaInput = z.infer<
  typeof DocumentRehostMediaInputSchema
>;

export const DocumentRehostMediaResultSchema = z.strictObject({
  queued: z.boolean(),
  reason: z.enum([
    "queued",
    "reused_pending_dispatch",
    "in_flight",
    "already_done",
    "no_external_media",
    "retries_exhausted",
    "dispatch_unavailable",
  ]),
  documentId: z.uuid(),
  snapshotId: z.uuid().nullable(),
  externalImageCount: z.number().int().nonnegative(),
});
export type DocumentRehostMediaResult = z.infer<
  typeof DocumentRehostMediaResultSchema
>;

export type ImageInspectionFailureReason =
  | "empty"
  | "too_large"
  | "svg_rejected"
  | "unsupported_format"
  | "corrupt_header"
  | "tracking_pixel";

export type ImageInspectionResult =
  | {
      readonly ok: true;
      readonly mimeType: MediaMime;
      readonly width: number;
      readonly height: number;
      readonly byteSize: number;
    }
  | {
      readonly ok: false;
      readonly reason: ImageInspectionFailureReason;
      readonly message: string;
    };

function readU16BE(bytes: Uint8Array, offset: number): number | null {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  if (b0 === undefined || b1 === undefined) return null;
  return (b0 << 8) | b1;
}

function readU16LE(bytes: Uint8Array, offset: number): number | null {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  if (b0 === undefined || b1 === undefined) return null;
  return b0 | (b1 << 8);
}

function readU32BE(bytes: Uint8Array, offset: number): number | null {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  if (
    b0 === undefined ||
    b1 === undefined ||
    b2 === undefined ||
    b3 === undefined
  ) {
    return null;
  }
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function readU32LE(bytes: Uint8Array, offset: number): number | null {
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  if (
    b0 === undefined ||
    b1 === undefined ||
    b2 === undefined ||
    b3 === undefined
  ) {
    return null;
  }
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.byteLength) return "";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    const code = bytes[offset + i];
    if (code === undefined) return "";
    out += String.fromCharCode(code);
  }
  return out;
}

function startsWithBytes(
  bytes: Uint8Array,
  prefix: readonly number[],
): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function looksLikeSvgOrHtml(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, Math.min(512, bytes.byteLength));
  let start = 0;
  if (probe[0] === 0xef && probe[1] === 0xbb && probe[2] === 0xbf) {
    start = 3;
  }
  const head = new TextDecoder("utf-8", { fatal: false })
    .decode(probe.subarray(start))
    .trimStart()
    .toLowerCase();
  return (
    head.startsWith("<svg") ||
    head.startsWith("<?xml") ||
    head.startsWith("<!doctype svg") ||
    head.startsWith("<!doctype html") ||
    head.startsWith("<html")
  );
}

function validateDimensions(
  mimeType: MediaMime,
  width: number,
  height: number,
  byteSize: number,
): ImageInspectionResult {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION
  ) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "Image dimensions are invalid",
    };
  }
  if (width * height > MAX_DECODED_IMAGE_PIXELS) {
    return {
      ok: false,
      reason: "too_large",
      message: "Image pixel area exceeds limit",
    };
  }
  if (width <= 1 && height <= 1) {
    return {
      ok: false,
      reason: "tracking_pixel",
      message: "1x1 tracking pixel images are rejected",
    };
  }
  return { ok: true, mimeType, width, height, byteSize };
}

function isValidPngBitDepthForColorType(
  bitDepth: number,
  colorType: number,
): boolean {
  switch (colorType) {
    case 0:
      return (
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8 ||
        bitDepth === 16
      );
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return (
        bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8
      );
    default:
      return false;
  }
}

function validatePngZlibStreamHeader(
  idatChunks: readonly Uint8Array[],
  totalBytes: number,
): boolean {
  if (totalBytes < 6) {
    return false;
  }
  const head = new Uint8Array(Math.min(11, totalBytes));
  let copied = 0;
  for (const chunk of idatChunks) {
    if (copied >= head.byteLength) break;
    const take = Math.min(chunk.byteLength, head.byteLength - copied);
    head.set(chunk.subarray(0, take), copied);
    copied += take;
  }
  const cmf = head[0];
  const flg = head[1];
  const blockHead = head[2];
  if (cmf === undefined || flg === undefined || blockHead === undefined) {
    return false;
  }
  if ((cmf & 0x0f) !== 8 || cmf >> 4 > 7) {
    return false;
  }
  if (((cmf << 8) | flg) % 31 !== 0) {
    return false;
  }
  if ((flg & 0x20) !== 0) {
    return false;
  }
  const btype = (blockHead >> 1) & 0x03;
  if (btype === 3) {
    return false;
  }
  if (btype === 0) {
    if (totalBytes < 11) {
      return false;
    }
    const len = readU16LE(head, 3);
    const nlen = readU16LE(head, 5);
    if (len === null || nlen === null || (len ^ nlen) !== 0xffff) {
      return false;
    }
    if (totalBytes < 11 + len) {
      return false;
    }
  }
  return true;
}

const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function computePngChunkCrc32(
  bytes: Uint8Array,
  start: number,
  end: number,
): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) break;
    crc = (PNG_CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isValidPngChunkType(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const code = bytes[offset + i];
    if (
      code === undefined ||
      !((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))
    ) {
      return false;
    }
  }
  return true;
}

function inspectPng(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength < 33) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG image is truncated",
    };
  }
  const ihdrLen = readU32BE(bytes, 8);
  const ihdrType = readAscii(bytes, 12, 4);
  if (ihdrLen !== 13 || ihdrType !== "IHDR") {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG missing valid IHDR chunk",
    };
  }
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const compressionMethod = bytes[26];
  const filterMethod = bytes[27];
  const interlaceMethod = bytes[28];
  if (
    width === null ||
    height === null ||
    bitDepth === undefined ||
    colorType === undefined ||
    compressionMethod === undefined ||
    filterMethod === undefined ||
    interlaceMethod === undefined
  ) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG missing IHDR dimensions",
    };
  }
  if (
    !isValidPngBitDepthForColorType(bitDepth, colorType) ||
    compressionMethod !== 0 ||
    filterMethod !== 0 ||
    (interlaceMethod !== 0 && interlaceMethod !== 1)
  ) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IHDR metadata is invalid",
    };
  }

  let offset = 8;
  let sawIhdr = false;
  let sawPlte = false;
  let sawIdat = false;
  let endedIdatRun = false;
  let sawIend = false;
  const idatChunks: Uint8Array[] = [];
  let totalIdatBytes = 0;
  while (offset + 12 <= bytes.byteLength) {
    const chunkLen = readU32BE(bytes, offset);
    const chunkType = readAscii(bytes, offset + 4, 4);
    if (chunkLen === null || chunkType.length !== 4) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "PNG chunk header is truncated",
      };
    }
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset > bytes.byteLength) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "PNG chunk payload is truncated",
      };
    }
    if (!isValidPngChunkType(bytes, offset + 4)) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "PNG chunk type contains non-ASCII-letter bytes",
      };
    }
    const storedCrc = readU32BE(bytes, offset + 8 + chunkLen);
    const computedCrc = computePngChunkCrc32(
      bytes,
      offset + 4,
      offset + 8 + chunkLen,
    );
    if (storedCrc === null || storedCrc !== computedCrc) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: `PNG ${chunkType} chunk failed CRC-32 verification`,
      };
    }
    if (chunkType === "IHDR") {
      if (sawIhdr) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "PNG contains duplicate IHDR chunk",
        };
      }
      sawIhdr = true;
    } else if (chunkType === "PLTE") {
      const maxPlteBytes = colorType === 3 ? 3 * (1 << bitDepth) : 3 * 256;
      if (
        colorType === 0 ||
        colorType === 4 ||
        sawPlte ||
        sawIdat ||
        chunkLen === 0 ||
        chunkLen % 3 !== 0 ||
        chunkLen > maxPlteBytes
      ) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "PNG PLTE palette chunk is invalid",
        };
      }
      sawPlte = true;
    } else if (chunkType === "IDAT") {
      if (endedIdatRun) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "PNG IDAT chunks must be consecutive",
        };
      }
      sawIdat = true;
      if (chunkLen > 0) {
        idatChunks.push(bytes.subarray(offset + 8, offset + 8 + chunkLen));
        totalIdatBytes += chunkLen;
      }
    } else {
      if (sawIdat) {
        endedIdatRun = true;
      }
      if (chunkType === "IEND") {
        if (chunkLen !== 0) {
          return {
            ok: false,
            reason: "corrupt_header",
            message: "PNG IEND chunk must be empty",
          };
        }
        sawIend = true;
        break;
      }
      const firstTypeByte = bytes[offset + 4] ?? 0;
      if ((firstTypeByte & 0x20) === 0) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: `PNG contains unrecognized critical chunk ${chunkType}`,
        };
      }
    }
    offset = nextOffset;
  }
  if (colorType === 3 && !sawPlte) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "Indexed-color PNG missing required PLTE palette chunk",
    };
  }
  if (totalIdatBytes === 0) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG missing IDAT image data",
    };
  }
  if (!sawIend) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG missing IEND terminator",
    };
  }
  if (!validatePngZlibStreamHeader(idatChunks, totalIdatBytes)) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IDAT zlib stream is invalid",
    };
  }
  return validateDimensions("image/png", width, height, bytes.byteLength);
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function inspectJpeg(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength < 12) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "JPEG image is truncated",
    };
  }
  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let sawSos = false;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "JPEG marker stream is invalid",
      };
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    const marker = bytes[offset];
    if (marker === undefined) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "JPEG marker is truncated",
      };
    }
    offset += 1;

    if (marker === 0xd9) {
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    const segmentLen = readU16BE(bytes, offset);
    if (
      segmentLen === null ||
      segmentLen < 2 ||
      offset + segmentLen > bytes.byteLength
    ) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "JPEG segment is truncated",
      };
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLen < 8) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "JPEG SOF segment is malformed",
        };
      }
      height = readU16BE(bytes, offset + 3);
      width = readU16BE(bytes, offset + 5);
    }

    offset += segmentLen;
    if (marker === 0xda) {
      sawSos = true;
      break;
    }
  }

  if (width === null || height === null || !sawSos) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "JPEG missing frame dimensions or scan data",
    };
  }

  let end = bytes.byteLength;
  while (end > offset && bytes[end - 1] === 0x00) {
    end -= 1;
  }
  if (end < offset + 2 || bytes[end - 2] !== 0xff || bytes[end - 1] !== 0xd9) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "JPEG missing EOI terminator",
    };
  }
  if (end - 2 <= offset) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "JPEG missing entropy-coded scan data",
    };
  }

  return validateDimensions("image/jpeg", width, height, bytes.byteLength);
}

function skipGifSubBlocks(
  bytes: Uint8Array,
  startOffset: number,
): { readonly nextOffset: number; readonly dataBytes: number } | null {
  let offset = startOffset;
  let dataBytes = 0;
  while (offset < bytes.byteLength) {
    const blockLen = bytes[offset];
    if (blockLen === undefined) {
      return null;
    }
    offset += 1;
    if (blockLen === 0) {
      return { nextOffset: offset, dataBytes };
    }
    if (offset + blockLen > bytes.byteLength) {
      return null;
    }
    dataBytes += blockLen;
    offset += blockLen;
  }
  return null;
}

function inspectGif(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength < 14) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "GIF image is truncated",
    };
  }
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  const packed = bytes[10];
  if (width === null || height === null || packed === undefined) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "GIF missing logical screen dimensions",
    };
  }

  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    offset += gctSize;
    if (offset > bytes.byteLength) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "GIF global color table is truncated",
      };
    }
  }

  let sawImageFrame = false;
  let sawTrailer = false;
  while (offset < bytes.byteLength) {
    const introducer = bytes[offset];
    offset += 1;
    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.byteLength) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF extension block is truncated",
        };
      }
      offset += 1;
      const skipped = skipGifSubBlocks(bytes, offset);
      if (skipped === null) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF extension sub-blocks are truncated",
        };
      }
      offset = skipped.nextOffset;
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.byteLength) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF image descriptor is truncated",
        };
      }
      const frameW = readU16LE(bytes, offset + 4);
      const frameH = readU16LE(bytes, offset + 6);
      const framePacked = bytes[offset + 8];
      if (
        frameW === null ||
        frameH === null ||
        framePacked === undefined ||
        frameW <= 0 ||
        frameH <= 0
      ) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF image frame dimensions are invalid",
        };
      }
      offset += 9;
      if ((framePacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((framePacked & 0x07) + 1));
        offset += lctSize;
        if (offset > bytes.byteLength) {
          return {
            ok: false,
            reason: "corrupt_header",
            message: "GIF local color table is truncated",
          };
        }
      }
      const lzwMinCodeSize = bytes[offset];
      if (
        lzwMinCodeSize === undefined ||
        lzwMinCodeSize < 2 ||
        lzwMinCodeSize > 11
      ) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF LZW minimum code size is invalid",
        };
      }
      offset += 1;
      const skipped = skipGifSubBlocks(bytes, offset);
      if (skipped === null || skipped.dataBytes === 0) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "GIF image frame data is truncated or empty",
        };
      }
      offset = skipped.nextOffset;
      sawImageFrame = true;
      continue;
    }
    return {
      ok: false,
      reason: "corrupt_header",
      message: "GIF contains an unexpected block introducer",
    };
  }

  if (!sawImageFrame) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "GIF contains zero image frames",
    };
  }
  if (!sawTrailer) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "GIF missing trailer terminator",
    };
  }
  return validateDimensions("image/gif", width, height, bytes.byteLength);
}

function inspectWebp(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength < 30) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "WebP image is truncated",
    };
  }
  const riffSize = readU32LE(bytes, 4);
  if (riffSize === null || riffSize < 12 || riffSize + 8 > bytes.byteLength) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "WebP RIFF container is truncated",
    };
  }
  const chunkType = readAscii(bytes, 12, 4);
  const chunkSize = readU32LE(bytes, 16);
  if (chunkSize === null || 20 + chunkSize > bytes.byteLength) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "WebP primary chunk is truncated",
    };
  }

  if (chunkType === "VP8 ") {
    if (
      chunkSize < 10 ||
      bytes[23] !== 0x9d ||
      bytes[24] !== 0x01 ||
      bytes[25] !== 0x2a
    ) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8 keyframe header is invalid",
      };
    }
    const rawW = readU16LE(bytes, 26);
    const rawH = readU16LE(bytes, 28);
    if (rawW === null || rawH === null) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8 dimensions are missing",
      };
    }
    return validateDimensions(
      "image/webp",
      rawW & 0x3fff,
      rawH & 0x3fff,
      bytes.byteLength,
    );
  }

  if (chunkType === "VP8L") {
    if (chunkSize < 5 || bytes[20] !== 0x2f) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8L header is invalid",
      };
    }
    const bits = readU32LE(bytes, 21);
    if (bits === null) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8L dimensions are missing",
      };
    }
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return validateDimensions("image/webp", width, height, bytes.byteLength);
  }

  if (chunkType === "VP8X") {
    if (chunkSize < 10) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8X header is invalid",
      };
    }
    const w0 = bytes[24];
    const w1 = bytes[25];
    const w2 = bytes[26];
    const h0 = bytes[27];
    const h1 = bytes[28];
    const h2 = bytes[29];
    if (
      w0 === undefined ||
      w1 === undefined ||
      w2 === undefined ||
      h0 === undefined ||
      h1 === undefined ||
      h2 === undefined
    ) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8X dimensions are missing",
      };
    }
    const riffEnd = 8 + riffSize;
    let cursor = 20 + chunkSize + (chunkSize & 1);
    let sawImageBitstream = false;
    while (cursor + 8 <= riffEnd) {
      const subType = readAscii(bytes, cursor, 4);
      const subSize = readU32LE(bytes, cursor + 4);
      if (subSize === null || cursor + 8 + subSize > riffEnd) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "WebP VP8X sub-chunk is truncated",
        };
      }
      if (
        (subType === "VP8 " || subType === "VP8L" || subType === "ANMF") &&
        subSize > 0
      ) {
        sawImageBitstream = true;
      }
      cursor += 8 + subSize + (subSize & 1);
    }
    if (!sawImageBitstream) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "WebP VP8X container missing image bitstream chunk",
      };
    }
    const width = (w0 | (w1 << 8) | (w2 << 16)) + 1;
    const height = (h0 | (h1 << 8) | (h2 << 16)) + 1;
    return validateDimensions("image/webp", width, height, bytes.byteLength);
  }

  return {
    ok: false,
    reason: "corrupt_header",
    message: "WebP uses an unsupported chunk header",
  };
}

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly payloadStart: number;
  readonly end: number;
}

function readIsoBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
): readonly IsoBox[] | null {
  const boxes: IsoBox[] = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) return null;
    const size32 = readU32BE(bytes, pos);
    const type = readAscii(bytes, pos + 4, 4);
    if (size32 === null || type.length !== 4) return null;
    let boxSize = size32;
    let payloadStart = pos + 8;
    if (size32 === 0) {
      boxSize = end - pos;
    } else if (size32 === 1) {
      if (pos + 16 > end) return null;
      const high = readU32BE(bytes, pos + 8);
      const low = readU32BE(bytes, pos + 12);
      if (high === null || low === null || high !== 0) return null;
      boxSize = low;
      payloadStart = pos + 16;
    }
    if (boxSize < payloadStart - pos || pos + boxSize > end) return null;
    boxes.push({ type, start: pos, payloadStart, end: pos + boxSize });
    pos += boxSize;
  }
  return boxes;
}

function inspectAvif(bytes: Uint8Array): ImageInspectionResult {
  const topBoxes = readIsoBoxes(bytes, 0, bytes.byteLength);
  if (topBoxes === null || topBoxes.length === 0) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "AVIF container boxes are truncated",
    };
  }
  const ftyp = topBoxes[0];
  if (ftyp === undefined || ftyp.type !== "ftyp") {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "AVIF missing ftyp box",
    };
  }
  const majorBrand = readAscii(bytes, ftyp.payloadStart, 4);
  let hasAvifBrand = majorBrand === "avif" || majorBrand === "avis";
  for (let pos = ftyp.payloadStart + 8; pos + 4 <= ftyp.end; pos += 4) {
    const brand = readAscii(bytes, pos, 4);
    if (brand === "avif" || brand === "avis") {
      hasAvifBrand = true;
      break;
    }
  }
  if (!hasAvifBrand) {
    return {
      ok: false,
      reason: "unsupported_format",
      message: "ISO BMFF payload is not an AVIF image",
    };
  }

  const hasMediaData = topBoxes.some(
    (box) => box.type === "mdat" && box.end > box.payloadStart,
  );
  if (!hasMediaData) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "AVIF container missing non-empty mdat payload",
    };
  }

  for (const box of topBoxes) {
    if (box.type !== "meta") continue;
    const metaChildren = readIsoBoxes(bytes, box.payloadStart + 4, box.end);
    if (metaChildren === null) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "AVIF meta box is truncated",
      };
    }
    for (const child of metaChildren) {
      if (child.type !== "iprp") continue;
      const iprpChildren = readIsoBoxes(bytes, child.payloadStart, child.end);
      if (iprpChildren === null) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "AVIF iprp box is truncated",
        };
      }
      for (const prop of iprpChildren) {
        if (prop.type !== "ipco") continue;
        const ipcoChildren = readIsoBoxes(bytes, prop.payloadStart, prop.end);
        if (ipcoChildren === null) {
          return {
            ok: false,
            reason: "corrupt_header",
            message: "AVIF ipco box is truncated",
          };
        }
        for (const entry of ipcoChildren) {
          if (entry.type !== "ispe") continue;
          if (entry.end - entry.payloadStart < 12) {
            return {
              ok: false,
              reason: "corrupt_header",
              message: "AVIF ispe box is truncated",
            };
          }
          const width = readU32BE(bytes, entry.payloadStart + 4);
          const height = readU32BE(bytes, entry.payloadStart + 8);
          if (width === null || height === null) {
            return {
              ok: false,
              reason: "corrupt_header",
              message: "AVIF ispe dimensions are missing",
            };
          }
          return validateDimensions(
            "image/avif",
            width,
            height,
            bytes.byteLength,
          );
        }
      }
    }
  }

  return {
    ok: false,
    reason: "corrupt_header",
    message: "AVIF missing ispe spatial dimensions box",
  };
}

/** Verifies magic bytes, byte cap, decoded dimensions, and rejects SVG and 1x1 trackers. */
export function inspectImageBytes(bytes: Uint8Array): ImageInspectionResult {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      reason: "empty",
      message: "Image payload is empty",
    };
  }
  if (bytes.byteLength > MAX_MEDIA_BYTES) {
    return {
      ok: false,
      reason: "too_large",
      message: `Image exceeds maximum size of ${String(MAX_MEDIA_BYTES)} bytes`,
    };
  }
  if (looksLikeSvgOrHtml(bytes)) {
    return {
      ok: false,
      reason: "svg_rejected",
      message: "SVG and HTML image payloads are rejected",
    };
  }

  if (
    startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return inspectPng(bytes);
  }
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return inspectJpeg(bytes);
  }
  const head6 = readAscii(bytes, 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return inspectGif(bytes);
  }
  if (readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP") {
    return inspectWebp(bytes);
  }
  if (bytes.byteLength >= 12 && readAscii(bytes, 4, 4) === "ftyp") {
    return inspectAvif(bytes);
  }

  return {
    ok: false,
    reason: "unsupported_format",
    message: "Unsupported or unrecognized image format",
  };
}

const StorageErrorPayloadSchema = z.object({
  statusCode: z.union([z.number(), z.string()]).optional(),
  error: z.string().optional(),
  message: z.string().optional(),
});

export function encodeStorageKey(storageKey: string): string {
  return storageKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export const DocumentRefreshInputSchema = z.strictObject({
  documentId: z.uuid(),
});
export type DocumentRefreshInput = z.infer<typeof DocumentRefreshInputSchema>;

export const DocumentRefreshResultSchema = z.strictObject({
  queued: z.boolean(),
  reason: z.enum([
    "queued",
    "already_fetching",
    "missing_url",
    "not_web",
    "blocked_target",
    "dispatch_unavailable",
  ]),
  documentId: z.uuid(),
});
export type DocumentRefreshResult = z.infer<typeof DocumentRefreshResultSchema>;

export function isStorageObjectNotFound(
  status: number,
  bodyText: string,
): boolean {
  if (status !== 400 && status !== 404) {
    return false;
  }

  let parsedPayload: z.infer<typeof StorageErrorPayloadSchema> | null = null;
  const trimmed = bodyText.trim();
  if (trimmed.length > 0) {
    try {
      const raw: unknown = JSON.parse(trimmed);
      const parsed = StorageErrorPayloadSchema.safeParse(raw);
      if (parsed.success) {
        parsedPayload = parsed.data;
      }
    } catch {
      parsedPayload = null;
    }
  }

  const errorText = (parsedPayload?.error ?? "").trim().toLowerCase();
  const messageText = (parsedPayload?.message ?? "").trim().toLowerCase();
  if (errorText.includes("bucket") || messageText.includes("bucket")) {
    return false;
  }

  if (status === 404) {
    return true;
  }

  if (parsedPayload === null) {
    return false;
  }

  const statusCode =
    parsedPayload.statusCode === undefined
      ? null
      : String(parsedPayload.statusCode).trim();
  const isObjectMissingError =
    errorText === "not_found" ||
    errorText === "not found" ||
    messageText === "object not found" ||
    messageText === "the resource was not found";

  return statusCode === "404" && isObjectMissingError;
}
