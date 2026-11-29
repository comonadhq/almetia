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
  const pathname = safe.split(/[?#]/)[0] ?? "/";
  for (const prefix of AUTH_LOOP_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return "/";
    }
  }
  return safe;
}
