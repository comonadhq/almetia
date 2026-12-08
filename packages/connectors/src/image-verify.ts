import { inflateSync } from "node:zlib";
import {
  inspectImageBytes,
  type ImageInspectionResult,
} from "@almetia/schemas";

const MAX_PNG_INFLATE_BYTES = 64 * 1024 * 1024;

function extractPngIdatBuffer(bytes: Uint8Array): Buffer | null {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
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
    const len = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const nextOffset = offset + 12 + len;
    if (nextOffset > bytes.byteLength) return null;
    if (type === "IDAT" && len > 0) {
      chunks.push(bytes.subarray(offset + 8, offset + 8 + len));
      total += len;
    }
    offset = nextOffset;
    if (type === "IEND") break;
  }
  if (total === 0) return null;
  const combined = Buffer.allocUnsafe(total);
  let pos = 0;
  for (const chunk of chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return combined;
}

const PNG_ADAM7_PASSES: readonly (readonly [number, number, number, number])[] =
  [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
  ];

function pngChannelsForColorType(colorType: number): number | null {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return null;
  }
}

function computeExpectedPngScanlines(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlaceMethod: number,
): {
  readonly totalBytes: number;
  readonly rowStrides: readonly number[];
} | null {
  const channels = pngChannelsForColorType(colorType);
  if (channels === null) return null;
  const bitsPerPixel = channels * bitDepth;
  const rowStrides: number[] = [];
  let totalBytes = 0;

  if (interlaceMethod === 0) {
    const stride = 1 + Math.ceil((width * bitsPerPixel) / 8);
    totalBytes = height * stride;
    if (totalBytes > MAX_PNG_INFLATE_BYTES) return null;
    for (let y = 0; y < height; y += 1) {
      rowStrides.push(stride);
    }
    return { totalBytes, rowStrides };
  }

  if (interlaceMethod === 1) {
    for (const [x0, y0, xs, ys] of PNG_ADAM7_PASSES) {
      const passW = Math.floor((width - x0 + xs - 1) / xs);
      const passH = Math.floor((height - y0 + ys - 1) / ys);
      if (passW <= 0 || passH <= 0) continue;
      const stride = 1 + Math.ceil((passW * bitsPerPixel) / 8);
      totalBytes += passH * stride;
      if (totalBytes > MAX_PNG_INFLATE_BYTES) return null;
      for (let y = 0; y < passH; y += 1) {
        rowStrides.push(stride);
      }
    }
    return totalBytes > 0 ? { totalBytes, rowStrides } : null;
  }

  return null;
}

/** Runs pure magic/header/dimension checks plus bounded server-side zlib inflate and scanline verification on PNG IDAT streams. */
export function verifyRehostImageBytes(
  bytes: Uint8Array,
): ImageInspectionResult {
  const base = inspectImageBytes(bytes);
  if (!base.ok) return base;
  if (base.mimeType !== "image/png") {
    return base;
  }
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlaceMethod = bytes[28];
  if (
    bitDepth === undefined ||
    colorType === undefined ||
    interlaceMethod === undefined
  ) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IHDR header is truncated",
    };
  }
  const expected = computeExpectedPngScanlines(
    base.width,
    base.height,
    bitDepth,
    colorType,
    interlaceMethod,
  );
  if (expected === null) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG decoded raster exceeds safe scanline bounds",
    };
  }
  const idat = extractPngIdatBuffer(bytes);
  if (idat === null) {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IDAT stream could not be extracted",
    };
  }
  try {
    const inflated = inflateSync(idat, {
      maxOutputLength: expected.totalBytes,
    });
    if (inflated.byteLength !== expected.totalBytes) {
      return {
        ok: false,
        reason: "corrupt_header",
        message: "PNG IDAT inflated byte length does not match IHDR dimensions",
      };
    }
    let offset = 0;
    for (const stride of expected.rowStrides) {
      const filterByte = inflated[offset];
      if (filterByte === undefined || filterByte > 4) {
        return {
          ok: false,
          reason: "corrupt_header",
          message: "PNG scanline contains an invalid filter byte",
        };
      }
      offset += stride;
    }
  } catch {
    return {
      ok: false,
      reason: "corrupt_header",
      message: "PNG IDAT compressed stream failed inflate verification",
    };
  }
  return base;
}
