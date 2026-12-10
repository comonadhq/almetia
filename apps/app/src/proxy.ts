import { type NextRequest, NextResponse } from "next/server";
import { safePostAuthPath } from "./lib/auth/internal-path";
import { updateSession } from "./lib/supabase/middleware";

const PUBLIC_SEGMENTS = ["/login", "/auth"];

function inSegment(pathname: string, segment: string): boolean {
  return pathname === segment || pathname.startsWith(`${segment}/`);
}

function isPublicPath(pathname: string): boolean {
  return PUBLIC_SEGMENTS.some((segment) => inSegment(pathname, segment));
}

export default async function proxy(request: NextRequest) {
  const { response, user, configured } = await updateSession(request);
  if (!configured) {
    return response;
  }

  const pathname = request.nextUrl.pathname;

  if (!user && !isPublicPath(pathname)) {
    const basePath = request.nextUrl.basePath;
    const loginPath = basePath.length > 0 ? `${basePath}/login` : "/login";
    const target = new URL(loginPath, request.nextUrl.origin);
    const next = `${pathname}${request.nextUrl.search}`;
    if (next !== "/") {
      target.searchParams.set("next", next);
    }
    const redirectResponse = NextResponse.redirect(target, 307);
    for (const cookie of response.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }
    return redirectResponse;
  }

  if (user && inSegment(pathname, "/login")) {
    const safeNext = safePostAuthPath(request.nextUrl.searchParams.get("next"));
    const basePath = request.nextUrl.basePath;
    const relativeTarget =
      basePath.length > 0 &&
      safeNext !== basePath &&
      !safeNext.startsWith(`${basePath}/`)
        ? `${basePath}${safeNext}`
        : safeNext;
    const target = new URL(relativeTarget, request.nextUrl.origin);
    const redirectResponse = NextResponse.redirect(target, 307);
    for (const cookie of response.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }
    return redirectResponse;
  }

  return response;
}

export const config = {
  matcher: ["/((?!api|_next|_vercel|.*\\..*).*)"],
};
