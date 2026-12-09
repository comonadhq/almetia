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

function isSharedWhitespaceScalar(cp: number): boolean {
  if (cp >= 0x0009 && cp <= 0x000d) return true;
  if (cp === 0x0020 || cp === 0x0085 || cp === 0x00a0 || cp === 0x1680) {
    return true;
  }
  if (cp >= 0x2000 && cp <= 0x200b) return true;
  return (
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000 ||
    cp === 0xfeff
  );
}

function isAsciiDigit(cp: number): boolean {
  return cp >= 0x30 && cp <= 0x39;
}

function isAsciiHex(cp: number): boolean {
  return (
    isAsciiDigit(cp) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66)
  );
}

function isTokenStopScalar(cp: number): boolean {
  return (
    isSharedWhitespaceScalar(cp) ||
    cp <= 0x1f ||
    cp === 0x7f ||
    cp === 0x3c ||
    cp === 0x3e ||
    cp === 0x22
  );
}

function isForbiddenUrlScalar(cp: number): boolean {
  return isTokenStopScalar(cp) || cp === 0x5c;
}

function isTrailingUrlPunctuationScalar(cp: number): boolean {
  return (
    cp === 0x2e ||
    cp === 0x2c ||
    cp === 0x3b ||
    cp === 0x3a ||
    cp === 0x21 ||
    cp === 0x3f ||
    cp === 0x27 ||
    cp === 0x22
  );
}

function isSentenceTerminatorScalar(cp: number): boolean {
  return cp === 0x2e || cp === 0x21 || cp === 0x3f;
}

function trimSharedWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isSharedWhitespaceScalar(value.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isSharedWhitespaceScalar(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

function asciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 0x20);
    } else {
      out += value[i] ?? "";
    }
  }
  return out;
}

function matchHttpSchemePrefixLength(value: string, offset: number): number {
  const remaining = value.length - offset;
  if (remaining < 7) return 0;
  const c0 = value.charCodeAt(offset) | 0x20;
  const c1 = value.charCodeAt(offset + 1) | 0x20;
  const c2 = value.charCodeAt(offset + 2) | 0x20;
  const c3 = value.charCodeAt(offset + 3) | 0x20;
  if (c0 !== 0x68 || c1 !== 0x74 || c2 !== 0x74 || c3 !== 0x70) {
    return 0;
  }
  if (
    remaining >= 8 &&
    (value.charCodeAt(offset + 4) | 0x20) === 0x73 &&
    value.charCodeAt(offset + 5) === 0x3a &&
    value.charCodeAt(offset + 6) === 0x2f &&
    value.charCodeAt(offset + 7) === 0x2f
  ) {
    return 8;
  }
  if (
    value.charCodeAt(offset + 4) === 0x3a &&
    value.charCodeAt(offset + 5) === 0x2f &&
    value.charCodeAt(offset + 6) === 0x2f
  ) {
    return 7;
  }
  return 0;
}

function isAllAsciiDigits(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isAsciiDigit(value.charCodeAt(i))) return false;
  }
  return true;
}

function isValidPort(portText: string | null): boolean {
  if (portText === null || portText.length === 0) {
    return true;
  }
  if (!isAllAsciiDigits(portText)) {
    return false;
  }
  let firstNonZero = 0;
  while (
    firstNonZero < portText.length &&
    portText.charCodeAt(firstNonZero) === 0x30
  ) {
    firstNonZero += 1;
  }
  const stripped = portText.slice(firstNonZero);
  if (stripped.length === 0 || stripped.length > 5) {
    return false;
  }
  const port = Number(stripped);
  return port >= 1 && port <= 65_535;
}

function isValidIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3 || !isAllAsciiDigits(part)) {
      return false;
    }
    if (part.length > 1 && part.charCodeAt(0) === 0x30) {
      return false;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return false;
    }
  }
  return true;
}

function countIpv6SideGroups(
  side: string,
  allowTrailingIpv4: boolean,
): number | null {
  if (side.length === 0) return 0;
  const segments = side.split(":");
  let groups = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    if (segment.length === 0) return null;
    if (
      allowTrailingIpv4 &&
      i === segments.length - 1 &&
      segment.includes(".")
    ) {
      if (!isValidIpv4(segment)) return null;
      groups += 2;
      continue;
    }
    if (segment.length > 4) return null;
    for (let j = 0; j < segment.length; j += 1) {
      if (!isAsciiHex(segment.charCodeAt(j))) return null;
    }
    groups += 1;
  }
  return groups;
}

function isValidIpv6(inner: string): boolean {
  if (inner.length === 0) return false;
  const parts = inner.split("::");
  if (parts.length > 2) return false;
  if (parts.length === 2) {
    const left = countIpv6SideGroups(parts[0] ?? "", false);
    const right = countIpv6SideGroups(parts[1] ?? "", true);
    if (left === null || right === null) return false;
    return left + right <= 7;
  }
  return countIpv6SideGroups(parts[0] ?? "", true) === 8;
}

function isValidDomainOrIpv4Host(host: string): boolean {
  if (host.length === 0) return false;
  const lower = asciiLower(host);
  if (lower === "localhost") return true;
  if (lower.startsWith(".") || lower.endsWith(".")) return false;
  const labels = lower.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0) return false;
  }
  const lastLabel = labels[labels.length - 1] ?? "";
  if (isAllAsciiDigits(lastLabel)) {
    return isValidIpv4(lower);
  }
  for (const label of labels) {
    if (label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    for (let i = 0; i < label.length;) {
      const cp = label.codePointAt(i);
      if (cp === undefined) return false;
      const step = cp > 0xffff ? 2 : 1;
      const allowed =
        (cp >= 0x61 && cp <= 0x7a) ||
        isAsciiDigit(cp) ||
        cp === 0x2d ||
        cp === 0x5f ||
        (cp >= 0xa0 && !isSharedWhitespaceScalar(cp));
      if (!allowed) return false;
      i += step;
    }
  }
  return true;
}

export function parseBareHttpUrl(rawCandidate: string): string | null {
  let candidate = trimSharedWhitespace(rawCandidate);
  if (
    candidate.startsWith("<") &&
    candidate.endsWith(">") &&
    candidate.length >= 2
  ) {
    candidate = trimSharedWhitespace(candidate.slice(1, -1));
  }
  if (candidate.length === 0) {
    return null;
  }
  for (let i = 0; i < candidate.length;) {
    const cp = candidate.codePointAt(i);
    if (cp === undefined || isForbiddenUrlScalar(cp)) {
      return null;
    }
    i += cp > 0xffff ? 2 : 1;
  }
  const schemeLen = matchHttpSchemePrefixLength(candidate, 0);
  if (schemeLen === 0) {
    return null;
  }
  const normalized =
    (schemeLen === 8 ? "https://" : "http://") + candidate.slice(schemeLen);
  const afterScheme = normalized.slice(schemeLen);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority =
    authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.length === 0) {
    return null;
  }

  let hostPort = authority;
  const atIndex = authority.lastIndexOf("@");
  if (atIndex !== -1) {
    const userinfo = authority.slice(0, atIndex);
    if (
      userinfo.includes("@") ||
      userinfo.includes("[") ||
      userinfo.includes("]")
    ) {
      return null;
    }
    hostPort = authority.slice(atIndex + 1);
  }
  if (hostPort.length === 0) {
    return null;
  }

  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    if (closeBracket === -1) return null;
    const ipv6Inner = hostPort.slice(1, closeBracket);
    if (!isValidIpv6(ipv6Inner)) return null;
    const remainder = hostPort.slice(closeBracket + 1);
    if (remainder.length > 0) {
      if (!remainder.startsWith(":")) return null;
      if (!isValidPort(remainder.slice(1))) return null;
    }
    return normalized;
  }

  if (hostPort.includes("[") || hostPort.includes("]")) {
    return null;
  }
  const colon = hostPort.indexOf(":");
  const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
  const portText = colon === -1 ? null : hostPort.slice(colon + 1);
  if (!isValidPort(portText)) {
    return null;
  }
  if (!isValidDomainOrIpv4Host(host)) {
    return null;
  }
  return normalized;
}

function countCharCode(text: string, target: number): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === target) count += 1;
  }
  return count;
}

function stripTrailingUrlPunctuation(token: string): string {
  let current = token;
  while (current.length > 0) {
    const last = current.charCodeAt(current.length - 1);
    if (isTrailingUrlPunctuationScalar(last)) {
      current = current.slice(0, -1);
      continue;
    }
    if (
      last === 0x29 &&
      countCharCode(current, 0x29) > countCharCode(current, 0x28)
    ) {
      current = current.slice(0, -1);
      continue;
    }
    if (
      last === 0x5d &&
      countCharCode(current, 0x5d) > countCharCode(current, 0x5b)
    ) {
      current = current.slice(0, -1);
      continue;
    }
    break;
  }
  return current;
}

export function extractFirstHttpUrl(text: string): string | null {
  let i = 0;
  while (i < text.length) {
    const schemeLen = matchHttpSchemePrefixLength(text, i);
    if (schemeLen === 0) {
      const cp = text.codePointAt(i);
      i += cp !== undefined && cp > 0xffff ? 2 : 1;
      continue;
    }
    let end = i + schemeLen;
    while (end < text.length) {
      const cp = text.codePointAt(end);
      if (cp === undefined || isTokenStopScalar(cp)) {
        break;
      }
      end += cp > 0xffff ? 2 : 1;
    }
    const token = text.slice(i, end);
    const cleaned = stripTrailingUrlPunctuation(token);
    const valid = parseBareHttpUrl(cleaned);
    if (valid !== null) {
      return valid;
    }
    i = end;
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
      const lastScalar =
        firstLine.length > 0
          ? firstLine.charCodeAt(firstLine.length - 1)
          : undefined;
      if (
        secondUrl !== null &&
        firstLine.length <= MAX_TITLE_LINE_UTF16 &&
        lastScalar !== undefined &&
        !isSentenceTerminatorScalar(lastScalar) &&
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
