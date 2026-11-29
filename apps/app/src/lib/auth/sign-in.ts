"use client";

import { createBrowserSupabaseClient } from "../supabase/browser";
import { safePostAuthPath } from "./internal-path";

export type SendEmailCodeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "rate_limited" | "error" };

export type VerifyEmailCodeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "invalid" | "locked" | "error" };

interface AuthErrorLike {
  readonly code?: string | undefined;
  readonly status?: number | undefined;
}

function isRateLimit(error: AuthErrorLike): boolean {
  return (
    error.status === 429 ||
    error.code === "over_request_rate_limit" ||
    error.code === "over_email_send_rate_limit"
  );
}

function isUnreachable(error: AuthErrorLike): boolean {
  return (
    error.status !== undefined && (error.status === 0 || error.status >= 500)
  );
}

export async function sendEmailSignInCode(
  email: string,
  next: string | null,
): Promise<SendEmailCodeResult> {
  const supabase = createBrowserSupabaseClient();
  const safeNext = safePostAuthPath(next);
  const redirectQuery =
    safeNext !== "/" ? `?next=${encodeURIComponent(safeNext)}` : "";

  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      shouldCreateUser: true,
      emailRedirectTo: `${window.location.origin}/auth/confirm${redirectQuery}`,
    },
  });

  if (!error) {
    return { ok: true };
  }
  if (isRateLimit(error)) {
    return { ok: false, reason: "rate_limited" };
  }
  return { ok: false, reason: "error" };
}

export async function verifyEmailSignInCode(
  email: string,
  token: string,
): Promise<VerifyEmailCodeResult> {
  const supabase = createBrowserSupabaseClient();
  const { data, error } = await supabase.auth.verifyOtp({
    email,
    token,
    type: "email",
  });

  if (!error && data.user) {
    return { ok: true };
  }

  const cause: AuthErrorLike = error ?? {};
  if (isRateLimit(cause)) {
    return { ok: false, reason: "locked" };
  }
  if (isUnreachable(cause)) {
    return { ok: false, reason: "error" };
  }
  return { ok: false, reason: "invalid" };
}

export async function signInWithGoogleOAuth(
  next: string | null,
): Promise<
  { readonly ok: true } | { readonly ok: false; readonly message: string }
> {
  const supabase = createBrowserSupabaseClient();
  const safeNext = safePostAuthPath(next);
  const redirectQuery =
    safeNext !== "/" ? `?next=${encodeURIComponent(safeNext)}` : "";

  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: `${window.location.origin}/auth/callback${redirectQuery}`,
      queryParams: {
        prompt: "select_account",
      },
    },
  });

  if (error) {
    return {
      ok: false,
      message: "Could not start Google sign-in. Try email instead.",
    };
  }
  return { ok: true };
}

export async function signOutAccount(): Promise<void> {
  const supabase = createBrowserSupabaseClient();
  await supabase.auth.signOut();
  window.location.assign("/login");
}
