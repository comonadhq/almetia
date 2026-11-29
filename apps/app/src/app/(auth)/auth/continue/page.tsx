import { buttonVariants } from "@almetia/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/auth-card";
import { ContinueForm } from "@/components/auth/continue-form";
import { confirmLinkTypeOf } from "@/lib/auth/confirm-landing";
import { safePostAuthPath } from "@/lib/auth/internal-path";

export const metadata: Metadata = {
  title: "Confirm sign-in",
  referrer: "same-origin",
  robots: { index: false, follow: false },
};

export default async function AuthContinuePage({
  searchParams,
}: {
  readonly searchParams: Promise<{
    readonly token_hash?: string;
    readonly type?: string;
    readonly next?: string;
  }>;
}) {
  const params = await searchParams;
  const tokenHash = params.token_hash?.trim() ?? "";
  const linkType = confirmLinkTypeOf(params.type ?? null);
  const next = safePostAuthPath(params.next);

  if (tokenHash.length === 0 || linkType === null) {
    return (
      <AuthCard
        title="This link is incomplete"
        subtitle="Request a fresh sign-in link and 6-digit code to continue."
      >
        <Link
          href="/login"
          className={buttonVariants({
            variant: "default",
            size: "lg",
            className: "w-full",
          })}
        >
          Back to sign in
        </Link>
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="Continue to Almetia"
      subtitle="Confirm below to finish signing in to your personal Space."
    >
      <ContinueForm tokenHash={tokenHash} type={linkType} next={next} />
      <div className="mt-3 text-center">
        <Link
          href="/login"
          className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Back to sign in
        </Link>
      </div>
    </AuthCard>
  );
}
