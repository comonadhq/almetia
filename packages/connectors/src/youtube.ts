import {
  MAX_TRANSCRIPT_BYTES,
  type ResolvedTranscriptFormat,
  type TranscriptFormat,
  utf8ByteLength,
} from "@almetia/schemas";

export interface TranscriptCue {
  readonly startSeconds: number | null;
  readonly timestampLabel: string | null;
  readonly text: string;
}

export interface ParsedTranscript {
  readonly format: ResolvedTranscriptFormat;
  readonly cues: readonly TranscriptCue[];
  readonly markdown: string;
  readonly sanitizedHtml: string;
  readonly wordCount: number;
}

export type ParseTranscriptResult =
  | { readonly ok: true; readonly value: ParsedTranscript }
  | {
      readonly ok: false;
      readonly code:
        "transcript_too_large" | "empty_transcript" | "invalid_transcript";
      readonly message: string;
    };

const VTT_TIME_RE =
  /^(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})(?:\s.*)?$/;
const SRT_TIME_RE =
  /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})(?:\s.*)?$/;
const PLAIN_TIMESTAMP_LINE_RE =
  /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]|(\d{1,2}:\d{2}(?::\d{2})?))$/;

function formatSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${String(hours)}:${mm}:${ss}` : `${mm}:${ss}`;
}

function parseTimestampMs(
  hoursStr: string | undefined,
  minutesStr: string,
  secondsStr: string,
  millisStr: string,
): number {
  const hours = hoursStr !== undefined ? Number.parseInt(hoursStr, 10) : 0;
  const minutes = Number.parseInt(minutesStr, 10);
  const seconds = Number.parseInt(secondsStr, 10);
  const millis = Number.parseInt(millisStr, 10);
  return (hours * 3600 + minutes * 60 + seconds) * 1000 + millis;
}

function parsePlainTimestampLabel(raw: string): {
  readonly seconds: number;
  readonly label: string;
} | null {
  const parts = raw.split(":").map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts;
    if (m === undefined || s === undefined || s >= 60) return null;
    const total = m * 60 + s;
    return { seconds: total, label: formatSeconds(total) };
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    if (
      h === undefined ||
      m === undefined ||
      s === undefined ||
      m >= 60 ||
      s >= 60
    ) {
      return null;
    }
    const total = h * 3600 + m * 60 + s;
    return { seconds: total, label: formatSeconds(total) };
  }
  return null;
}

function decodeSafeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

const DANGEROUS_BLOCK_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "svg",
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 58
  );
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function findClosingTagEnd(
  lower: string,
  tagName: string,
  fromIndex: number,
): number {
  const needle = `</${tagName}`;
  let pos = fromIndex;
  while (pos < lower.length) {
    const found = lower.indexOf(needle, pos);
    if (found === -1) return -1;
    let after = found + needle.length;
    while (after < lower.length && isWhitespaceCode(lower.charCodeAt(after))) {
      after += 1;
    }
    if (after < lower.length && lower.charCodeAt(after) === 62) {
      return after + 1;
    }
    pos = found + needle.length;
  }
  return -1;
}

function stripHtmlTagsAndBlocksPass(text: string): string {
  const len = text.length;
  const lower = text.toLowerCase();
  const missingCloseTags = new Set<string>();
  const out: string[] = [];
  let i = 0;

  while (i < len) {
    const nextLt = text.indexOf("<", i);
    if (nextLt === -1) {
      out.push(text.slice(i));
      break;
    }
    if (nextLt > i) {
      out.push(text.slice(i, nextLt));
    }

    let cursor = nextLt + 1;
    let isClosing = false;
    if (cursor < len && text.charCodeAt(cursor) === 47) {
      isClosing = true;
      cursor += 1;
    }

    if (cursor >= len || !isAsciiLetter(text.charCodeAt(cursor))) {
      out.push("<");
      i = nextLt + 1;
      continue;
    }

    const nameStart = cursor;
    while (cursor < len && isTagNameChar(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    const tagName = lower.slice(nameStart, cursor);

    let gt = -1;
    let nestedLt = -1;
    for (let j = cursor; j < len; j++) {
      const code = text.charCodeAt(j);
      if (code === 62) {
        gt = j;
        break;
      }
      if (code === 60) {
        nestedLt = j;
        break;
      }
    }

    if (gt === -1) {
      if (nestedLt !== -1) {
        out.push(text.slice(nextLt, nestedLt));
        i = nestedLt;
        continue;
      }
      out.push(text.slice(nextLt));
      break;
    }

    if (!isClosing && DANGEROUS_BLOCK_TAGS.has(tagName)) {
      if (!missingCloseTags.has(tagName)) {
        const closeEnd = findClosingTagEnd(lower, tagName, gt + 1);
        if (closeEnd !== -1) {
          out.push(" ");
          i = closeEnd;
          continue;
        }
        missingCloseTags.add(tagName);
      }
    }

    out.push(" ");
    i = gt + 1;
  }

  return out.join("");
}

function stripHtmlBounded(text: string): string {
  let cleaned = text;
  for (let pass = 0; pass < 3; pass++) {
    const next = stripHtmlTagsAndBlocksPass(cleaned);
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

function stripRawHtmlAndDangerousBlocks(raw: string): string {
  const preCleaned = raw
    .replace(/\{\\an\d\}/gi, " ")
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?\.\d{3}>/g, " ");
  const decoded = decodeSafeEntities(stripHtmlBounded(preCleaned));
  return stripHtmlBounded(decoded)
    .replace(/\b(?:javascript|vbscript|data):/gi, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).filter((word) => word.length > 0).length;
}

function detectTranscriptFormat(
  normalized: string,
  requested: TranscriptFormat,
  filename?: string,
): ResolvedTranscriptFormat {
  if (requested !== "auto") return requested;
  const lowerName = filename?.trim().toLowerCase() ?? "";
  if (lowerName.endsWith(".vtt")) return "vtt";
  if (lowerName.endsWith(".srt")) return "srt";
  if (lowerName.endsWith(".txt")) return "txt";

  const trimmed = normalized.trimStart();
  if (/^WEBVTT(?:\s|$)/.test(trimmed)) return "vtt";

  const lines = trimmed.split("\n");
  for (const line of lines.slice(0, 20)) {
    const candidate = line.trim();
    if (SRT_TIME_RE.test(candidate)) return "srt";
    if (VTT_TIME_RE.test(candidate)) return "vtt";
  }
  return "txt";
}

function parseWebVttCues(normalized: string): readonly TranscriptCue[] {
  const blocks = normalized.split(/\n{2,}/);
  const cues: TranscriptCue[] = [];
  let prevCue: { readonly text: string; readonly endMs: number } | null = null;

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    const first = lines[0] ?? "";
    if (
      /^WEBVTT(?:\s|$)/.test(first) ||
      /^NOTE(?:\s|$)/.test(first) ||
      /^STYLE(?:\s|$)/.test(first) ||
      /^REGION(?:\s|$)/.test(first)
    ) {
      continue;
    }

    let timeIndex = -1;
    let timeMatch: RegExpExecArray | null = null;
    for (let i = 0; i < Math.min(lines.length, 2); i++) {
      const candidate = lines[i] ?? "";
      const m = VTT_TIME_RE.exec(candidate);
      if (m !== null) {
        timeIndex = i;
        timeMatch = m;
        break;
      }
    }
    if (timeIndex < 0 || timeMatch === null) continue;

    const textLines = lines
      .slice(timeIndex + 1)
      .map((line) => stripRawHtmlAndDangerousBlocks(line))
      .filter((line) => line.length > 0);
    if (textLines.length === 0) continue;

    const joined = textLines.join(" ").replace(/\s+/g, " ").trim();
    if (joined.length === 0) continue;

    const startMs = parseTimestampMs(
      timeMatch[1],
      timeMatch[2] ?? "00",
      timeMatch[3] ?? "00",
      timeMatch[4] ?? "000",
    );
    const endMs = Math.max(
      startMs,
      parseTimestampMs(
        timeMatch[5],
        timeMatch[6] ?? "00",
        timeMatch[7] ?? "00",
        timeMatch[8] ?? "000",
      ),
    );
    if (
      prevCue !== null &&
      joined === prevCue.text &&
      startMs <= prevCue.endMs
    ) {
      prevCue = {
        text: prevCue.text,
        endMs: Math.max(prevCue.endMs, endMs),
      };
      continue;
    }

    const startSeconds = Math.floor(startMs / 1000);
    cues.push({
      startSeconds,
      timestampLabel: formatSeconds(startSeconds),
      text: joined,
    });
    prevCue = { text: joined, endMs };
  }

  return cues;
}

function parseSrtCues(normalized: string): readonly TranscriptCue[] {
  const blocks = normalized.split(/\n{2,}/);
  const cues: TranscriptCue[] = [];
  let prevCue: { readonly text: string; readonly endMs: number } | null = null;

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    let timeIndex = -1;
    let timeMatch: RegExpExecArray | null = null;
    for (let i = 0; i < Math.min(lines.length, 2); i++) {
      const candidate = lines[i] ?? "";
      const m = SRT_TIME_RE.exec(candidate);
      if (m !== null) {
        timeIndex = i;
        timeMatch = m;
        break;
      }
    }
    if (timeIndex < 0 || timeMatch === null) continue;

    const textLines = lines
      .slice(timeIndex + 1)
      .map((line) => stripRawHtmlAndDangerousBlocks(line))
      .filter((line) => line.length > 0);
    if (textLines.length === 0) continue;

    const joined = textLines.join(" ").replace(/\s+/g, " ").trim();
    if (joined.length === 0) continue;

    const startMs = parseTimestampMs(
      timeMatch[1],
      timeMatch[2] ?? "00",
      timeMatch[3] ?? "00",
      timeMatch[4] ?? "000",
    );
    const endMs = Math.max(
      startMs,
      parseTimestampMs(
        timeMatch[5],
        timeMatch[6] ?? "00",
        timeMatch[7] ?? "00",
        timeMatch[8] ?? "000",
      ),
    );
    if (
      prevCue !== null &&
      joined === prevCue.text &&
      startMs <= prevCue.endMs
    ) {
      prevCue = {
        text: prevCue.text,
        endMs: Math.max(prevCue.endMs, endMs),
      };
      continue;
    }

    const startSeconds = Math.floor(startMs / 1000);
    cues.push({
      startSeconds,
      timestampLabel: formatSeconds(startSeconds),
      text: joined,
    });
    prevCue = { text: joined, endMs };
  }

  return cues;
}

function parsePlainTextCues(normalized: string): readonly TranscriptCue[] {
  const rawLines = normalized.split("\n");
  const cues: TranscriptCue[] = [];
  let pendingTimestamp: {
    readonly seconds: number;
    readonly label: string;
  } | null = null;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const joined = paragraphLines.join(" ").replace(/\s+/g, " ").trim();
    paragraphLines = [];
    if (joined.length === 0) return;
    cues.push({
      startSeconds: pendingTimestamp?.seconds ?? null,
      timestampLabel: pendingTimestamp?.label ?? null,
      text: joined,
    });
    pendingTimestamp = null;
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      flushParagraph();
      continue;
    }

    const standaloneTs = PLAIN_TIMESTAMP_LINE_RE.exec(trimmed);
    if (standaloneTs !== null) {
      flushParagraph();
      const rawTs = standaloneTs[1] ?? standaloneTs[2] ?? "";
      pendingTimestamp = parsePlainTimestampLabel(rawTs);
      continue;
    }

    const inlineTs = /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+(.+)$/.exec(trimmed);
    if (inlineTs !== null) {
      const tsParsed = parsePlainTimestampLabel(inlineTs[1] ?? "");
      const body = stripRawHtmlAndDangerousBlocks(inlineTs[2] ?? "");
      if (tsParsed !== null && body.length > 0) {
        flushParagraph();
        cues.push({
          startSeconds: tsParsed.seconds,
          timestampLabel: tsParsed.label,
          text: body,
        });
        continue;
      }
    }

    const cleaned = stripRawHtmlAndDangerousBlocks(trimmed);
    if (cleaned.length > 0) {
      paragraphLines.push(cleaned);
    }
  }
  flushParagraph();

  return cues;
}

/** Parses and XSS-sanitizes a user-supplied VTT, SRT, or plain-text transcript. */
export function parseTranscript(input: {
  readonly content: string;
  readonly format?: TranscriptFormat | undefined;
  readonly filename?: string | undefined;
}): ParseTranscriptResult {
  if (utf8ByteLength(input.content) > MAX_TRANSCRIPT_BYTES) {
    return {
      ok: false,
      code: "transcript_too_large",
      message: "Transcript must be 2 MB or smaller",
    };
  }

  const normalized = input.content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    return {
      ok: false,
      code: "empty_transcript",
      message: "Transcript content is empty",
    };
  }

  const format = detectTranscriptFormat(
    normalized,
    input.format ?? "auto",
    input.filename,
  );
  let cues: readonly TranscriptCue[];
  switch (format) {
    case "vtt":
      cues = parseWebVttCues(normalized);
      break;
    case "srt":
      cues = parseSrtCues(normalized);
      break;
    case "txt":
      cues = parsePlainTextCues(normalized);
      break;
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }

  if (cues.length === 0) {
    return {
      ok: false,
      code: "invalid_transcript",
      message: `No readable transcript text found in ${format.toUpperCase()} input`,
    };
  }

  const markdownParagraphs = cues.map((cue) =>
    cue.timestampLabel !== null
      ? `[${cue.timestampLabel}] ${cue.text}`
      : cue.text,
  );
  const htmlParagraphs = cues.map((cue) => {
    const escapedText = escapeHtml(cue.text);
    if (cue.timestampLabel !== null) {
      return `<p><span data-timestamp="${String(cue.startSeconds ?? 0)}">[${escapeHtml(cue.timestampLabel)}]</span> ${escapedText}</p>`;
    }
    return `<p>${escapedText}</p>`;
  });

  const markdown = markdownParagraphs.join("\n\n");
  const sanitizedHtml = htmlParagraphs.join("\n");
  const wordCount = countWords(cues.map((cue) => cue.text).join(" "));

  return {
    ok: true,
    value: {
      format,
      cues,
      markdown,
      sanitizedHtml,
      wordCount,
    },
  };
}
