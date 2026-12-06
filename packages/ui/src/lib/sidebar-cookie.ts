export const SIDEBAR_COOKIE = "almetia-sidebar";
export const SIDEBAR_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export const SIDEBAR_STATES = ["expanded", "collapsed"] as const;
export type SidebarState = (typeof SIDEBAR_STATES)[number];

export function parseSidebarCookieValue(
  raw: string | null | undefined,
): SidebarState {
  return raw === "collapsed" ? "collapsed" : "expanded";
}

export function readSidebarCookieFromHeader(
  cookieHeader: string | null | undefined,
): SidebarState {
  if (!cookieHeader) {
    return "expanded";
  }

  for (const segment of cookieHeader.split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) {
      continue;
    }
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }
    const name = trimmed.slice(0, separatorIndex).trim();
    if (name !== SIDEBAR_COOKIE) {
      continue;
    }
    const rawValue = trimmed.slice(separatorIndex + 1).trim();
    try {
      return parseSidebarCookieValue(decodeURIComponent(rawValue));
    } catch {
      return "expanded";
    }
  }

  return "expanded";
}

export function serializeSidebarCookie(state: SidebarState): string {
  return `${SIDEBAR_COOKIE}=${state}; Path=/; Max-Age=${SIDEBAR_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
}

export function writeSidebarCookie(state: SidebarState): void {
  if (typeof document === "undefined") {
    return;
  }
  document.cookie = serializeSidebarCookie(state);
}

export function readBrowserSidebarCookie(): SidebarState {
  if (typeof document === "undefined") {
    return "expanded";
  }
  return readSidebarCookieFromHeader(document.cookie);
}

export function toggleSidebarRail(state: SidebarState): SidebarState {
  return state === "expanded" ? "collapsed" : "expanded";
}
