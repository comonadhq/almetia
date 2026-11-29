import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import { readSupabasePublicEnv } from "./env";

export interface SessionUser {
  readonly id: string;
  readonly email: string | null;
}

export async function updateSession(request: NextRequest): Promise<{
  readonly response: NextResponse;
  readonly user: SessionUser | null;
  readonly configured: boolean;
}> {
  const env = readSupabasePublicEnv();
  let response = NextResponse.next({ request });

  if (env === null) {
    return { response, user: null, configured: false };
  }

  const supabase = createServerClient(env.url, env.publishableKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  const {
    data: { user },
  } = await supabase.auth.getUser();

  return {
    response,
    user: user ? { id: user.id, email: user.email ?? null } : null,
    configured: true,
  };
}
