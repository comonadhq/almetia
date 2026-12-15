import { z } from "zod";

const CURSOR_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

export function isValidCursorTimestamp(value: string): boolean {
  const match = CURSOR_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  if (match[8] !== undefined && match[9] !== undefined) {
    const offsetHours = Number(match[8]);
    const offsetMinutes = Number(match[9]);
    if (
      offsetHours > 14 ||
      offsetMinutes > 59 ||
      (offsetHours === 14 && offsetMinutes > 0)
    ) {
      return false;
    }
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const PostgresTimestamptzTextSchema = z
  .string()
  .refine(isValidCursorTimestamp, {
    message: "Invalid cursor timestamp",
  });

const TimestampIdCursorPayloadSchema = z.tuple([
  PostgresTimestamptzTextSchema,
  z.uuid(),
]);

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64_DECODE_LUT: Readonly<Record<string, number>> = (() => {
  const lut: Record<string, number> = {};
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    const ch = BASE64URL_ALPHABET[i];
    if (ch !== undefined) {
      lut[ch] = i;
    }
  }
  lut["+"] = 62;
  lut["/"] = 63;
  return lut;
})();

export function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const out: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.byteLength;
    const hasB2 = i + 2 < bytes.byteLength;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out.push(
      BASE64URL_ALPHABET[(triple >> 18) & 0x3f] ?? "A",
      BASE64URL_ALPHABET[(triple >> 12) & 0x3f] ?? "A",
    );
    if (hasB1) {
      out.push(BASE64URL_ALPHABET[(triple >> 6) & 0x3f] ?? "A");
    }
    if (hasB2) {
      out.push(BASE64URL_ALPHABET[triple & 0x3f] ?? "A");
    }
  }
  return out.join("");
}

export function decodeBase64UrlUtf8(raw: string): string | null {
  if (raw.length === 0) {
    return "";
  }
  const unpadded = raw.replace(/=+$/, "");
  const padLen = raw.length - unpadded.length;
  if (padLen > 2 || (padLen > 0 && raw.length % 4 !== 0)) {
    return null;
  }
  const mod = unpadded.length % 4;
  if (mod === 1) {
    return null;
  }
  const byteLength = Math.floor((unpadded.length * 3) / 4);
  const bytes = new Uint8Array(byteLength);
  let outIdx = 0;
  for (let i = 0; i < unpadded.length; i += 4) {
    const c0 = BASE64_DECODE_LUT[unpadded[i] ?? ""];
    const c1 = BASE64_DECODE_LUT[unpadded[i + 1] ?? ""];
    if (c0 === undefined || c1 === undefined) {
      return null;
    }
    const ch2 = unpadded[i + 2];
    const ch3 = unpadded[i + 3];
    const c2 = ch2 !== undefined ? BASE64_DECODE_LUT[ch2] : 0;
    const c3 = ch3 !== undefined ? BASE64_DECODE_LUT[ch3] : 0;
    if (c2 === undefined || c3 === undefined) {
      return null;
    }
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes[outIdx] = (triple >> 16) & 0xff;
    outIdx += 1;
    if (ch2 !== undefined && outIdx < byteLength) {
      bytes[outIdx] = (triple >> 8) & 0xff;
      outIdx += 1;
    }
    if (ch3 !== undefined && outIdx < byteLength) {
      bytes[outIdx] = triple & 0xff;
      outIdx += 1;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function encodeTimestampIdCursor(timestamp: string, id: string): string {
  return encodeBase64UrlUtf8(JSON.stringify([timestamp, id]));
}

export function decodeTimestampIdCursor(
  raw: string,
): readonly [string, string] | null {
  const decoded = decodeBase64UrlUtf8(raw);
  if (decoded === null) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    return null;
  }
  const parsed = TimestampIdCursorPayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}
