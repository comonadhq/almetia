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
    const url = request.nextUrl.clone();
    const next = `${url.pathname}${url.search}`;
    url.pathname = "/login";
    url.search = next !== "/" ? `?next=${encodeURIComponent(next)}` : "";
    const redirectResponse = NextResponse.redirect(url, 307);
    for (const cookie of response.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }
    return redirectResponse;
  }

  if (user && inSegment(pathname, "/login")) {
    const safeNext = safePostAuthPath(request.nextUrl.searchParams.get("next"));
    const target = new URL(safeNext, request.nextUrl.origin);
    const url = request.nextUrl.clone();
    url.pathname = target.pathname;
    url.search = target.search;
    url.hash = target.hash;
    const redirectResponse = NextResponse.redirect(url, 307);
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
