import { safePostAuthPath } from "./internal-path";

export const CONFIRM_LINK_TYPES = [
  "email",
  "magiclink",
  "signup",
  "recovery",
  "invite",
  "email_change",
] as const;

export type ConfirmLinkType = (typeof CONFIRM_LINK_TYPES)[number];

export interface ConfirmLanding {
  readonly code: string | null;
  readonly tokenHash: string | null;
  readonly type: ConfirmLinkType | null;
  readonly next: string;
}

export function confirmLinkTypeOf(raw: string | null): ConfirmLinkType | null {
  if (raw === null) return null;
  return CONFIRM_LINK_TYPES.find((kind) => kind === raw) ?? null;
}

function nextFromRedirect(raw: string | null): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.pathname !== "/auth/confirm") {
    return null;
  }
  return url.searchParams.get("next");
}

export function confirmLanding(params: URLSearchParams): ConfirmLanding {
  const rawNext =
    params.get("next") ?? nextFromRedirect(params.get("redirect_to")) ?? "/";
  return {
    code: params.get("code"),
    tokenHash: params.get("token_hash"),
    type: confirmLinkTypeOf(params.get("type")),
    next: safePostAuthPath(rawNext),
  };
}

export function continueHref(link: {
  readonly tokenHash: string;
  readonly type: ConfirmLinkType;
  readonly next: string;
}): string {
  const params = new URLSearchParams({
    token_hash: link.tokenHash,
    type: link.type,
    next: safePostAuthPath(link.next),
  });
  return `/auth/continue?${params.toString()}`;
}

export function linkErrorHref(next: string): string {
  const safeNext = safePostAuthPath(next);
  const params = new URLSearchParams({ error: "auth" });
  if (safeNext !== "/") {
    params.set("next", safeNext);
  }
  return `/login?${params.toString()}`;
}

export function isSameOriginPost(headers: {
  readonly secFetchSite: string | null;
  readonly origin: string | null;
  readonly host: string | null;
  readonly forwardedHost: string | null;
}): boolean {
  if (headers.secFetchSite !== null) {
    return headers.secFetchSite === "same-origin";
  }
  if (headers.origin === null) {
    return true;
  }
  let originHost: string;
  try {
    originHost = new URL(headers.origin).host;
  } catch {
    return false;
  }
  return originHost === headers.host || originHost === headers.forwardedHost;
}
