import type { Metadata } from "next";
import { cookies } from "next/headers";
import { SignInPanel } from "@/components/auth/sign-in-panel";
import { safePostAuthPath } from "@/lib/auth/internal-path";
import {
  PREFERRED_PROVIDER_COOKIE,
  type PreferredSignInProvider,
} from "@/lib/auth/code-helpers";
import { isGoogleAuthEnabled } from "@/lib/supabase/env";

export const metadata: Metadata = {
  title: "Sign in",
  robots: { index: false, follow: false },
};

function parsePreferredMethod(
  value: string | undefined,
): PreferredSignInProvider | null {
  if (value === "google" || value === "email") {
    return value;
  }
  return null;
}

export default async function LoginPage({
  searchParams,
}: {
  readonly searchParams: Promise<{
    readonly next?: string;
    readonly error?: string;
  }>;
}) {
  const params = await searchParams;
  const cookieStore = await cookies();
  const preferredMethod = parsePreferredMethod(
    cookieStore.get(PREFERRED_PROVIDER_COOKIE)?.value,
  );
  const next = params.next ? safePostAuthPath(params.next) : null;

  return (
    <SignInPanel
      next={next}
      googleEnabled={isGoogleAuthEnabled()}
      preferredMethod={preferredMethod}
      hasLinkError={params.error === "auth"}
    />
  );
}
