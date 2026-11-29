import type { NextRequest, NextResponse } from "next/server";
import { safePostAuthPath } from "@/lib/auth/internal-path";
import { redirectToPath } from "@/lib/auth/relative-redirect";
import { PREFERRED_PROVIDER_COOKIE } from "@/lib/auth/code-helpers";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const { searchParams } = request.nextUrl;
  const code = searchParams.get("code");
  const next = safePostAuthPath(searchParams.get("next"));

  if (code) {
    const supabase = await createServerSupabaseClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      const response = redirectToPath(next);
      response.cookies.set(PREFERRED_PROVIDER_COOKIE, "google", {
        httpOnly: true,
        sameSite: "lax",
        secure: request.nextUrl.protocol === "https:",
        path: "/",
        maxAge: 31_536_000,
      });
      return response;
    }
  }

  return redirectToPath("/login?error=auth");
}
