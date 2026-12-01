"use client";

import { clearOfflineStore } from "../offline-store";
import { createBrowserSupabaseClient } from "../supabase/browser";
import { readSupabasePublicEnv } from "../supabase/env";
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

export interface SignOutAccountDependencies {
  readonly signOutGlobal?: () => Promise<{ readonly error?: unknown }>;
  readonly signOutLocal?: () => Promise<unknown>;
  readonly clearOffline?: () => Promise<void>;
  readonly redirectToLogin?: () => void;
}

export async function signOutAccount(
  deps?: SignOutAccountDependencies,
): Promise<void> {
  const clearOffline = deps?.clearOffline ?? clearOfflineStore;
  const redirectToLogin =
    deps?.redirectToLogin ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.assign("/login");
      }
    });

  try {
    if (deps?.signOutGlobal !== undefined) {
      try {
        const res = await deps.signOutGlobal();
        if (res.error) {
          await deps.signOutLocal?.().catch(() => undefined);
        }
      } catch {
        await deps.signOutLocal?.().catch(() => undefined);
      }
    } else if (readSupabasePublicEnv() !== null) {
      const supabase = createBrowserSupabaseClient();
      try {
        const { error } = await supabase.auth.signOut();
        if (error) {
          await supabase.auth
            .signOut({ scope: "local" })
            .catch(() => undefined);
        }
      } catch {
        await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
      }
    }
  } finally {
    await clearOffline().catch(() => undefined);
  }
  redirectToLogin();
}

export function subscribeOfflineAuthSignOutCleanup(
  onClear: () => Promise<void> = clearOfflineStore,
): () => void {
  if (typeof window === "undefined" || readSupabasePublicEnv() === null) {
    return () => {};
  }
  const supabase = createBrowserSupabaseClient();
  const {
    data: { subscription },
  } = supabase.auth.onAuthStateChange((event: string) => {
    if (event === "SIGNED_OUT") {
      void onClear().catch(() => undefined);
    }
  });
  return () => {
    subscription.unsubscribe();
  };
}
