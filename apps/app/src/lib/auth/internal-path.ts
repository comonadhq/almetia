const AUTH_LOOP_PREFIXES = ["/login", "/auth"];

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function internalPath(raw: string | null | undefined): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/";
  }
  if (trimmed.includes("\\") || hasControlChar(trimmed)) {
    return "/";
  }
  return trimmed;
}

export function safePostAuthPath(raw: string | null | undefined): string {
  const safe = internalPath(raw);
  let parsed: URL;
  try {
    parsed = new URL(safe, "https://almetia.invalid");
  } catch {
    return "/";
  }
  if (
    parsed.origin !== "https://almetia.invalid" ||
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//")
  ) {
    return "/";
  }
  for (const prefix of AUTH_LOOP_PREFIXES) {
    if (
      parsed.pathname === prefix ||
      parsed.pathname.startsWith(`${prefix}/`)
    ) {
      return "/";
    }
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}
