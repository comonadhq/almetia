export type SharedTextClassification =
  | { readonly kind: "empty" }
  | {
      readonly kind: "url";
      readonly url: string;
      readonly title: string | null;
    }
  | {
      readonly kind: "passage";
      readonly text: string;
      readonly sourceUrl: string | null;
    };

const MAX_TITLE_LINE_UTF16 = 140;
const SHARED_WS_EDGE_RE = /^[\s\u0085\uFEFF]+|[\s\u0085\uFEFF]+$/g;
const SHARED_WS_ANY_RE = /[\s\u0085\uFEFF]/;
const HTTP_TOKEN_RE = /https?:\/\/[^\s\u0085\uFEFF<>"]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"]$/;
const SENTENCE_TERMINATOR_RE = /[.!?]$/;

function trimSharedWhitespace(value: string): string {
  return value.replace(SHARED_WS_EDGE_RE, "");
}

function hasValidAuthorityPort(normalizedUrl: string): boolean {
  const afterScheme = normalizedUrl.startsWith("https://")
    ? normalizedUrl.slice(8)
    : normalizedUrl.slice(7);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const atIndex = authority.lastIndexOf("@");
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  let portText: string | null = null;
  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    if (closeBracket === -1) return false;
    if (closeBracket + 1 < hostPort.length) {
      if (hostPort[closeBracket + 1] !== ":") return false;
      portText = hostPort.slice(closeBracket + 2);
    }
  } else {
    const colon = hostPort.indexOf(":");
    if (colon !== -1) {
      portText = hostPort.slice(colon + 1);
    }
  }
  if (portText === null || portText.length === 0) {
    return true;
  }
  if (!/^\d{1,5}$/.test(portText)) {
    return false;
  }
  const port = Number(portText);
  return port >= 1 && port <= 65_535;
}

function normalizeHttpSchemePrefix(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.startsWith("https://")) {
    return `https://${raw.slice(8)}`;
  }
  if (lower.startsWith("http://")) {
    return `http://${raw.slice(7)}`;
  }
  return raw;
}

function isValidHttpHost(hostname: string): boolean {
  if (hostname.length === 0) return false;
  if (hostname === "localhost") return true;
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.length > 2;
  }
  return (
    hostname.includes(".") &&
    !hostname.startsWith(".") &&
    !hostname.endsWith(".")
  );
}

export function parseBareHttpUrl(rawCandidate: string): string | null {
  let candidate = trimSharedWhitespace(rawCandidate);
  if (candidate.startsWith("<") && candidate.endsWith(">")) {
    candidate = trimSharedWhitespace(candidate.slice(1, -1));
  }
  if (candidate.length === 0 || SHARED_WS_ANY_RE.test(candidate)) {
    return null;
  }
  const lower = candidate.toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return null;
  }
  const normalized = normalizeHttpSchemePrefix(candidate);
  if (!hasValidAuthorityPort(normalized)) {
    return null;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!isValidHttpHost(parsed.hostname)) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === target) count += 1;
  }
  return count;
}

function stripTrailingUrlPunctuation(token: string): string {
  let current = token;
  while (current.length > 0) {
    if (TRAILING_PUNCT_RE.test(current)) {
      current = current.slice(0, -1);
      continue;
    }
    if (
      current.endsWith(")") &&
      countChar(current, ")") > countChar(current, "(")
    ) {
      current = current.slice(0, -1);
      continue;
    }
    if (
      current.endsWith("]") &&
      countChar(current, "]") > countChar(current, "[")
    ) {
      current = current.slice(0, -1);
      continue;
    }
    break;
  }
  return current;
}

export function extractFirstHttpUrl(text: string): string | null {
  HTTP_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTP_TOKEN_RE.exec(text)) !== null) {
    const cleaned = stripTrailingUrlPunctuation(match[0]);
    const valid = parseBareHttpUrl(cleaned);
    if (valid !== null) {
      return valid;
    }
  }
  return null;
}

export function classifySharedText(rawText: string): SharedTextClassification {
  const trimmed = trimSharedWhitespace(rawText);
  if (trimmed.length === 0) {
    return { kind: "empty" };
  }

  const directUrl = parseBareHttpUrl(trimmed);
  if (directUrl !== null) {
    return { kind: "url", url: directUrl, title: null };
  }

  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((line) => trimSharedWhitespace(line))
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 2) {
    const firstLine = nonEmptyLines[0];
    const secondLine = nonEmptyLines[1];
    if (firstLine !== undefined && secondLine !== undefined) {
      const secondUrl = parseBareHttpUrl(secondLine);
      if (
        secondUrl !== null &&
        firstLine.length <= MAX_TITLE_LINE_UTF16 &&
        !SENTENCE_TERMINATOR_RE.test(firstLine) &&
        extractFirstHttpUrl(firstLine) === null
      ) {
        return { kind: "url", url: secondUrl, title: firstLine };
      }
    }
  }

  return {
    kind: "passage",
    text: trimmed,
    sourceUrl: extractFirstHttpUrl(trimmed),
  };
}
