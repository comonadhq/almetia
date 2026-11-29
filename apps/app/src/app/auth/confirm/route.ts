import type { NextRequest, NextResponse } from "next/server";
import {
  confirmLanding,
  continueHref,
  isSameOriginPost,
  linkErrorHref,
} from "@/lib/auth/confirm-landing";
import { redirectToPath } from "@/lib/auth/relative-redirect";
import { PREFERRED_PROVIDER_COOKIE } from "@/lib/auth/code-helpers";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { code, tokenHash, type, next } = confirmLanding(
    request.nextUrl.searchParams,
  );

  if (code) {
    const supabase = await createServerSupabaseClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      return redirectToPath(next);
    }
  }

  if (tokenHash && type !== null) {
    return redirectToPath(continueHref({ tokenHash, type, next }));
  }

  return redirectToPath("/login?error=auth");
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (
    !isSameOriginPost({
      secFetchSite: request.headers.get("sec-fetch-site"),
      origin: request.headers.get("origin"),
      host: request.headers.get("host"),
      forwardedHost: request.headers.get("x-forwarded-host"),
    })
  ) {
    return redirectToPath("/login?error=auth", 303);
  }

  const form = await request.formData().catch(() => null);
  const fields = new URLSearchParams();
  for (const name of ["token_hash", "type", "next"] as const) {
    const value = form?.get(name);
    if (typeof value === "string") {
      fields.set(name, value);
    }
  }

  const { tokenHash, type, next } = confirmLanding(fields);
  if (!tokenHash || type === null) {
    return redirectToPath(linkErrorHref(next), 303);
  }

  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type,
  });

  if (error) {
    return redirectToPath(linkErrorHref(next), 303);
  }

  const response = redirectToPath(next, 303);
  response.cookies.set(PREFERRED_PROVIDER_COOKIE, "email", {
    httpOnly: true,
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    path: "/",
    maxAge: 31_536_000,
  });
  return response;
}
